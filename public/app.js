const API = '/api';
// Rendering 200k DOM nodes freezes the tab; the full log is always downloadable.
const MAX_DOM_LINES = 20000;

const STATUS = {
  idle: { label: 'Idle', color: 'gray' },
  running: { label: 'Running', color: 'blue' },
  stopping: { label: 'Stopping…', color: 'gray' },
  passed: { label: 'Passed', color: 'green' },
  failed: { label: 'Failed', color: 'red' },
  stopped: { label: 'Stopped', color: 'gray' },
};

const $ = (id) => document.getElementById(id);

const el = {
  runBtn: $('run-btn'),
  buildBtn: $('build-btn'),
  testBtn: $('test-btn'),
  buildInfo: $('build-info'),
  stopBtn: $('stop-btn'),
  statusFlag: $('status-flag'),
  statusSpinner: $('status-spinner'),
  elapsed: $('elapsed'),
  seed: $('seed-field'),
  filter: $('filter-field'),
  filterHint: $('filter-hint'),
  jobsRow: $('jobs-row'),
  splitRow: $('split-row'),
  partitionsRow: $('partitions-row'),
  jobs: $('jobs-field'),
  ref: $('ref-field'),
  refRow: $('ref-row'),
  project: $('project-field'),
  projectHint: $('project-hint'),
  split: $('split-field'),
  splitHint: $('split-hint'),
  modeContainerBtn: $('mode-container-btn'),
  modeLocalBtn: $('mode-local-btn'),
  topbarTarget: $('topbar-target'),
  platformField: $('platform-field'),
  amd64Switch: $('amd64-switch'),
  hostBuildField: $('host-build-field'),
  hostBuildSwitch: $('host-build-switch'),
  coverageRow: $('coverage-row'),
  coverageSwitch: $('coverage-switch'),
  partitionBoxes: $('partition-checkboxes'),
  partitionSummary: $('partition-summary'),
  selectAll: $('select-all-btn'),
  selectNone: $('select-none-btn'),
  commandPreview: $('command-preview'),
  copyBtn: $('copy-btn'),
  coverageBtn: $('coverage-btn'),
  errorWrap: $('error-banner-wrap'),
  errorTitle: $('error-banner-title'),
  errorText: $('error-banner-text'),
  oomWrap: $('oom-banner-wrap'),
  oomTitle: $('oom-banner-title'),
  oomText: $('oom-banner-text'),
  oomCommand: $('oom-resize-command'),
  oomJobsBtn: $('oom-jobs-btn'),
  oomCopyBtn: $('oom-copy-btn'),
  oomResizeBtn: $('oom-resize-btn'),
  oomStopBtn: $('oom-stop-btn'),
  errorClose: $('error-banner-close'),
  oomClose: $('oom-banner-close'),
  projectOptions: $('project-options'),
  refOptions: $('ref-options'),
  runMeta: $('run-meta'),
  seedChip: $('seed-chip'),
  seedChipValue: $('seed-chip-value'),
  reuseSeed: $('reuse-seed-btn'),
  partitionGrid: $('partition-grid'),
  partitionProgress: $('partition-progress'),
  waitingHint: $('waiting-hint'),
  testProgress: $('test-progress'),
  testProgressText: $('test-progress-text'),
  testProgressFill: $('test-progress-fill'),
  currentTests: $('current-tests'),
  allTestsSwitch: $('all-tests-switch'),
  log: $('log'),
  logEmpty: $('log-empty'),
  autoscroll: $('autoscroll-switch'),
  lineCount: $('line-count'),
  clearBtn: $('clear-btn'),
};

const state = {
  config: { defaultJobs: 4, defaultSplit: 16, maxSplit: 64, refs: [], project: null, defaultCoverage: { container: true, local: false }, defaultHostBuild: true },
  mode: localStorage.getItem('versionrunner:mode') === 'local' ? 'local' : 'container',
  selectedPartitions: new Set(),
  run: { status: 'idle' },
  autoScroll: true,
  totalLines: 0,
  renderedLines: 0,
  droppedLines: 0,
  pendingRender: [], // { text, at }
  prevLineAt: null,
  renderScheduled: false,
  partitions: new Map(), // n -> { status, start, end, done, current, lastAt, failures } (server ms timestamps)
  showAllTests: false,
  hiddenTests: 0,
  lastOutputAt: null,
  runSeed: null,
  checkboxes: new Map(),
  docker: null, // GET /api/docker: { memGb, low, vessel, resizeCommand, … }
  builds: { container: null, local: null }, // last build per mode: { builtAt, coverage, ref, platform }
  resizing: false,
  memoryBannerDismissed: false,
};

// ── Helpers ─────────────────────────────────────────────────────────────────

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function isActive(status) {
  return status === 'running' || status === 'stopping';
}

// Buttons get `disabled`; links styled as buttons (coverage report) can't, so
// they get aria-disabled and leave the tab order.
function setDisabled(control, disabled) {
  if (control instanceof HTMLButtonElement) {
    control.disabled = disabled;
    return;
  }
  control.setAttribute('aria-disabled', String(disabled));
  control.tabIndex = disabled ? -1 : 0;
}

function setLoading(button, loading) {
  button.classList.toggle('is-loading', loading);
  button.toggleAttribute('aria-busy', loading);
}

function onClick(button, handler) {
  button.addEventListener('click', handler);
}

function setOptions(datalist, options) {
  datalist.replaceChildren(
    ...options.map(({ value, label }) => {
      const option = document.createElement('option');
      option.value = value;
      if (label) option.label = label;
      return option;
    }),
  );
}

// A pick from a <datalist> fires `input` without a typed character.
function isOptionPick(event) {
  return !(event instanceof InputEvent) || event.inputType === 'insertReplacementText';
}

// ── Parameters ──────────────────────────────────────────────────────────────

const MODE_LABELS = { container: 'Docker', local: 'Local' };

function range(count) {
  return Array.from({ length: count }, (_, i) => i + 1);
}

// The split typed in the form, clamped; the CI default when empty or invalid.
function formSplit() {
  const n = Number(String(el.split.value ?? '').trim());
  return Number.isInteger(n) && n >= 1 && n <= state.config.maxSplit ? n : state.config.defaultSplit;
}

// The split a run used, for its partition grid. A filtered run is one partition.
function runSplit(params) {
  if (params?.filter) return 1;
  return Number(params?.split) || state.config.defaultSplit;
}

function formFilter() {
  return String(el.filter.value ?? '').trim();
}

function allPartitions() {
  return range(formSplit());
}

function buildPartitionCheckboxes() {
  el.partitionBoxes.replaceChildren();
  state.checkboxes.clear();
  state.checkboxSplit = formSplit();
  for (const n of allPartitions()) {
    const label = document.createElement('label');
    label.className = 'inline-flex cursor-pointer items-center gap-1.5 text-[13px] tabular-nums select-none';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'checkbox';
    box.value = String(n);
    box.checked = true;
    box.addEventListener('change', () => {
      if (box.checked) state.selectedPartitions.add(n);
      else state.selectedPartitions.delete(n);
      updatePreview();
    });
    label.append(box, String(n));
    state.checkboxes.set(n, box);
    el.partitionBoxes.append(label);
  }
  state.selectedPartitions = new Set(allPartitions());
}

function setAllPartitions(checked) {
  state.selectedPartitions = new Set(checked ? allPartitions() : []);
  for (const box of state.checkboxes.values()) box.checked = checked;
  updatePreview();
}

// step: all (Build + Run), build, or test (Run, on the last build).
function readParams(step = 'all') {
  const local = state.mode === 'local';
  const filter = formFilter();
  return {
    step,
    mode: state.mode,
    seed: String(el.seed.value ?? '').trim(),
    filter,
    jobs: String(el.jobs.value ?? '').trim(),
    split: String(el.split.value ?? '').trim(),
    ref: local ? '' : String(el.ref.value ?? '').trim(),
    // Only offered on arm64 hosts; unchecked leaves the Makefile's native default.
    platform: !local && el.amd64Switch.checked ? 'linux/amd64' : '',
    hostBuild: local ? undefined : el.hostBuildSwitch.checked,
    coverage: el.coverageSwitch.checked,
    // A filtered run ignores the partition selection, even an empty one.
    partitions: filter ? undefined : [...state.selectedPartitions].sort((a, b) => a - b),
  };
}

function previewCommand(params) {
  // Mirrors lib/params.js cliArgs(): only what differs from the project defaults.
  const quote = (value) => (/[\s"'$|]/.test(value) ? `"${value.replace(/(["$\\`])/g, '\\$1')}"` : value);
  const parts = ['versionrunner run', '--project', quote(state.config.project?.display ?? '.'), '--mode', params.mode];
  const split = formSplit();
  if (params.seed) parts.push(`--seed ${params.seed}`);
  if (!params.filter) {
    if (split !== state.config.defaultSplit) parts.push(`--split ${split}`);
    if (params.partitions.length && params.partitions.length < split) {
      parts.push(`--partitions ${quote(params.partitions.join(' '))}`);
    }
    if (params.jobs && Number(params.jobs) !== state.config.defaultJobs) parts.push(`--jobs ${params.jobs}`);
  }
  if (params.filter) parts.push(`--filter ${quote(params.filter)}`);
  if (params.ref) parts.push(`--ref ${params.ref}`);
  if (params.platform) parts.push(`--platform ${params.platform}`);
  if (params.hostBuild != null && params.hostBuild !== state.config.defaultHostBuild) {
    parts.push(params.hostBuild ? '--host-build' : '--no-host-build');
  }
  const defaultCoverage = state.config.defaultCoverage[params.mode];
  if (!params.filter && params.coverage !== defaultCoverage) parts.push(params.coverage ? '--coverage' : '--no-coverage');
  parts.push('--progress');
  return parts.join(' ');
}

function updatePreview() {
  // A new split means a new set of partitions to pick from, and, while nothing
  // runs, a new output grid previewing the next run.
  if (formSplit() !== state.checkboxSplit) {
    buildPartitionCheckboxes();
    if (!isActive(state.run.status)) resetPartitionGrid({ split: formSplit() });
  }
  const params = readParams();
  el.commandPreview.textContent = previewCommand(params);
  const filtered = Boolean(params.filter);
  el.filterHint.classList.toggle('is-hidden', !filtered);
  for (const row of [el.jobsRow, el.splitRow, el.partitionsRow, el.coverageRow]) row.classList.toggle('is-inactive', filtered);
  // While idle, the grid previews the next run: one cell when filtered.
  if (!isActive(state.run.status) && el.partitionGrid.children.length !== runSplit({ filter: params.filter, split: formSplit() })) {
    resetPartitionGrid({ filter: params.filter, split: formSplit() });
  }
  const split = formSplit();
  const rawSplit = String(el.split.value ?? '').trim();
  const splitInvalid = rawSplit && String(split) !== rawSplit;
  el.splitHint.classList.toggle('is-hidden', !splitInvalid && split === state.config.defaultSplit);
  el.splitHint.textContent = splitInvalid
    ? `Enter a whole number from 1 to ${state.config.maxSplit}; using ${state.config.defaultSplit}.`
    : `CI splits in ${state.config.defaultSplit}: partition numbers and seeds won't line up with a CI run.`;
  const total = split;
  const count = params.partitions.length;
  el.partitionSummary.textContent =
    count === total ? `All ${total}` : count === 0 ? 'None selected' : `${count} of ${total}`;
  updateControls();
}

function setMode(mode) {
  state.mode = mode;
  localStorage.setItem('versionrunner:mode', mode);
  const local = mode === 'local';
  el.coverageSwitch.checked = Boolean(state.config.defaultCoverage[mode]);
  el.modeContainerBtn.classList.toggle('btn-primary', !local);
  el.modeContainerBtn.classList.toggle('btn-secondary', local);
  el.modeLocalBtn.classList.toggle('btn-primary', local);
  el.modeLocalBtn.classList.toggle('btn-secondary', !local);
  el.modeContainerBtn.setAttribute('aria-pressed', String(!local));
  el.modeLocalBtn.setAttribute('aria-pressed', String(local));
  // No git ref outside a git repository.
  el.refRow.classList.toggle('is-hidden', local || !state.config.currentBranch);
  el.platformField.classList.toggle('is-hidden', local || state.config.nativePlatform !== 'linux/arm64');
  el.hostBuildField.classList.toggle('is-hidden', local);
  el.coverageRow.classList.remove('is-hidden');
  state.memoryBannerDismissed = false;
  renderBuildInfo();
  renderStatus();
  updatePreview();
}

// ── Status / timer ──────────────────────────────────────────────────────────

const STEP_BUTTONS = { all: el.runBtn, build: el.buildBtn, test: el.testBtn };

function updateControls() {
  const status = state.run.status;
  const active = isActive(status);
  const busy = active || state.resizing;
  const noTests = state.selectedPartitions.size === 0 && !formFilter();
  const hasBuild = Boolean(state.builds[state.mode]);
  setDisabled(el.runBtn, busy || noTests);
  setDisabled(el.buildBtn, busy);
  setDisabled(el.testBtn, busy || noTests || !hasBuild);
  el.testBtn.title = hasBuild ? 'Run the tests on the last build, without building' : 'No build yet: press Build or Build + Run first';
  setDisabled(el.stopBtn, status !== 'running');
  for (const [step, button] of Object.entries(STEP_BUTTONS)) {
    setLoading(button, status === 'running' && (state.run.params?.step ?? 'all') === step);
  }
  el.statusSpinner.classList.toggle('is-hidden', !active);
}

function renderStatus() {
  const { status } = state.run;
  const meta = STATUS[status] || STATUS.idle;
  el.statusFlag.textContent = meta.label;
  el.statusFlag.dataset.color = meta.color;
  const mode = isActive(status) && state.run.params ? state.run.params.mode : state.mode;
  el.topbarTarget.textContent = `${state.config.project?.name ?? 'no project'} · ${MODE_LABELS[mode]}`;

  if (state.run.id) {
    const started = new Date(state.run.startedAt).toLocaleTimeString();
    el.runMeta.textContent = `Run #${state.run.id} · started ${started}${
      state.run.exitCode != null && !isActive(status) ? ` · exit ${state.run.exitCode}` : ''
    }`;
  } else {
    el.runMeta.textContent = '';
  }
  renderMemoryBanner();
  renderTestProgress();
  updateControls();
  tick();
}

function tick() {
  const { startedAt, finishedAt, status } = state.run;
  let text = '00:00';
  if (startedAt) text = formatDuration((finishedAt || Date.now()) - startedAt);
  el.elapsed.textContent = text;
  const meta = STATUS[status] || STATUS.idle;
  document.title = isActive(status)
    ? `● ${text} · ${meta.label} — versionrunner`
    : status === 'idle'
      ? `versionrunner · ${state.config.project?.name ?? 'no project'}`
      : `${meta.label} (${text}) — versionrunner`;
}

setInterval(() => {
  if (!isActive(state.run.status)) return;
  tick();
  renderPartitionGrid();
}, 1000);

// ── Partition grid ──────────────────────────────────────────────────────────

function selectedFromParams(params) {
  // A build runs no partition.
  if (params?.step === 'build') return new Set();
  if (params && params.partition) return new Set(params.partition.split(/\s+/).map(Number));
  return new Set(range(runSplit(params)));
}

function resetPartitionGrid(params) {
  const all = range(runSplit(params));
  const selected = selectedFromParams(params);
  state.partitions = new Map(
    all.map((n) => [
      n,
      { status: selected.has(n) ? 'queued' : 'skipped', start: null, end: null, done: 0, current: null, lastAt: null, failures: 0 },
    ]),
  );
  el.partitionGrid.replaceChildren(
    ...all.map((n) => {
      const cell = document.createElement('span');
      cell.dataset.partition = String(n);
      cell.textContent = String(n);
      return cell;
    }),
  );
  renderPartitionGrid();
}

function renderPartitionGrid() {
  let done = 0;
  let failed = 0;
  let running = 0;
  let selected = 0;
  for (const cell of el.partitionGrid.children) {
    const n = Number(cell.dataset.partition);
    const p = state.partitions.get(n);
    if (!p) continue;
    cell.className = `partition partition--${p.status}`;
    let title = `Partition ${n}: ${p.status}`;
    if (p.start != null && p.end != null) title += ` in ${formatDuration(p.end - p.start)}`;
    else if (p.status === 'running' && p.start != null) title += ` for ${formatDuration(Date.now() - p.start)}`;
    const expected = expectedFor(n);
    if (p.done) title += ` · ${p.done.toLocaleString()}${expected ? ` / ~${expected.toLocaleString()}` : ''} tests`;
    if (p.failures) title += ` · ${p.failures} failed`;
    if (p.status === 'running' && p.current) title += `\nLast finished: ${p.current}`;
    cell.title = title;
    if (expected && p.status === 'running') cell.style.setProperty('--pct', `${Math.min(100, (p.done / expected) * 100)}%`);
    else cell.style.removeProperty('--pct');
    if (p.status !== 'skipped') selected++;
    if (p.status === 'passed' || p.status === 'failed') done++;
    if (p.status === 'failed') failed++;
    if (p.status === 'running') running++;
  }
  if (!state.run.id || !selected) {
    el.partitionProgress.textContent = '';
    renderWaitingHint();
    return;
  }
  const parts = [`${done}/${selected} done`];
  if (running) parts.push(`${running} running`);
  if (failed) parts.push(`${failed} failed`);
  el.partitionProgress.textContent = parts.join(' · ');
  renderTestProgress();
  renderWaitingHint();
}

// ── Test progress ───────────────────────────────────────────────────────────

// How many tests past runs counted for partition n (the server's estimate).
function expectedFor(n) {
  return state.run.expected?.perPartition?.[n] ?? null;
}

// Counter + bar + the last finished test of each running partition, fed by the
// `[p3 · 412] ✓ …` lines run-tests-split.sh prints with PROGRESS=1.
function renderTestProgress() {
  const entries = [...state.partitions.entries()];
  const done = entries.reduce((sum, [, p]) => sum + p.done, 0);
  const failures = entries.reduce((sum, [, p]) => sum + p.failures, 0);
  if (!state.run.id || !done) {
    el.testProgress.classList.add('is-hidden');
    return;
  }
  const total = state.run.expected?.total;
  const active = isActive(state.run.status);
  // A finished run is complete whatever the estimate said.
  const pct = !active && state.run.status === 'passed' ? 100 : total ? Math.min(100, Math.floor((done / total) * 100)) : null;
  let text = `Tests: ${done.toLocaleString()}`;
  // Past totals are estimates: tests added since then can push `done` over them.
  if (total) text += ` / ~${Math.max(total, done).toLocaleString()} · ${pct}%`;
  else text += ' finished';
  if (failures) text += ` · ${failures} failed`;
  el.testProgressText.textContent = text;
  el.testProgressFill.style.width = pct != null ? `${pct}%` : active ? '' : '100%';
  el.testProgress.classList.toggle('test-progress--indeterminate', active && pct == null);

  const running = active ? entries.filter(([, p]) => p.status === 'running' && p.current) : [];
  el.currentTests.replaceChildren(
    ...running.map(([n, p]) => {
      const li = document.createElement('li');
      const id = document.createElement('span');
      id.className = 'current-tests__id';
      const expected = expectedFor(n);
      id.textContent = `p${n} · ${p.done.toLocaleString()}${expected ? `/~${expected.toLocaleString()}` : ''} · `;
      li.append(id, p.current);
      li.title = p.current;
      return li;
    }),
  );
  el.testProgress.classList.remove('is-hidden');
}

// Partitions write to their own log file inside the container and print only
// when they finish, so partitions run for minutes with no output at all. Say so,
// with timings, instead of letting the log look frozen.
const QUIET_HINT_AFTER_MS = 15000;

// A running partition that has not finished a test for this long is likely stuck
// on the one after its last finished test.
const STALL_AFTER_MS = 60000;

function renderWaitingHint() {
  const now = Date.now();
  const stalled =
    state.run.status === 'running'
      ? [...state.partitions.entries()].filter(([, p]) => p.status === 'running' && p.lastAt && now - p.lastAt >= STALL_AFTER_MS)
      : [];
  if (stalled.length) {
    el.waitingHint.textContent = stalled
      .map(
        ([n, p]) =>
          `Partition ${n} has not finished a test for ${formatDuration(now - p.lastAt)}. Last finished: ${p.current}. ` +
          'The test after it in that partition is probably hung.',
      )
      .join(' ');
    el.waitingHint.classList.remove('is-hidden');
    return;
  }
  const quietFor = state.lastOutputAt ? now - state.lastOutputAt : 0;
  if (state.run.status !== 'running' || quietFor < QUIET_HINT_AFTER_MS) {
    el.waitingHint.classList.add('is-hidden');
    return;
  }
  const running = [...state.partitions.entries()].filter(([, p]) => p.status === 'running');
  let text;
  if (running.length) {
    const since = Math.min(...running.map(([, p]) => p.start ?? now));
    const finished = [...state.partitions.values()]
      .filter((p) => p.start != null && p.end != null)
      .map((p) => p.end - p.start)
      .sort((a, b) => a - b);
    const median = finished.length ? finished[Math.floor(finished.length / 2)] : null;
    text =
      `Waiting on partition${running.length > 1 ? 's' : ''} ${running.map(([n]) => n).join(', ')}` +
      ` — running for ${formatDuration(now - since)}, last output ${formatDuration(quietFor)} ago.`;
    text +=
      median && now - since > 2 * median
        ? ` That is over twice the ${formatDuration(median)} the finished partitions took — a test may be hung. Stop and rerun that partition with the same seed to confirm.`
        : ' Each partition logs to its own file and prints only when it finishes, so this silence is expected.';
  } else {
    text =
      state.run.params?.mode === 'local'
        ? `No output for ${formatDuration(quietFor)}. ember build is still working.`
        : `No output for ${formatDuration(quietFor)}. The current Docker step (npm ci, ember build…) is still working.`;
  }
  el.waitingHint.textContent = text;
  el.waitingHint.classList.remove('is-hidden');
}

const PARTITION_EVENTS = [
  [/Launching partition (\d+) in background/, 'running', 'start'],
  [/✅ Partition (\d+) completed/, 'passed', 'end'],
  [/❌ Partition (\d+) (?:failed|coverage POST failed)/, 'failed', 'end'],
];
const SEED_LINE = /Ember Exam random seed: (\d+)/;
// BuildKit prefixes it with `#11 12.3 `.
const PROGRESS_LINE = /\[p(\d+) · (\d+)\] ([✓✗↷]) (.*?)(?: \((\d+) ms\))?$/;

function trackLine(line, at) {
  const progress = line.match(PROGRESS_LINE);
  if (progress) {
    const p = state.partitions.get(Number(progress[1]));
    if (!p) return false;
    const count = Number(progress[2]);
    // A coverage retry restarts the partition, and its count.
    if (count < p.done) p.failures = 0;
    p.done = count;
    p.current = progress[4];
    if (at) p.lastAt = at;
    if (progress[3] === '✗') p.failures++;
    return true;
  }
  let changed = false;
  for (const [pattern, status, edge] of PARTITION_EVENTS) {
    const match = line.match(pattern);
    if (!match) continue;
    const p = state.partitions.get(Number(match[1]));
    if (!p) continue;
    p.status = status;
    if (at) p[edge] = at;
    if (edge === 'start' && at) p.lastAt = at;
    changed = true;
    break;
  }
  if (!state.runSeed) {
    const seed = line.match(SEED_LINE);
    if (seed) {
      state.runSeed = seed[1];
      el.seedChipValue.textContent = seed[1];
      el.seedChip.classList.remove('is-hidden');
    }
  }
  return changed;
}

function settlePartitions(status) {
  if (status !== 'stopped' && status !== 'failed') return;
  // A stopped build (or a docker failure before tests) never reports the rest.
  for (const p of state.partitions.values()) {
    if (p.status === 'running' || (status === 'stopped' && p.status === 'queued')) p.status = 'cancelled';
  }
  renderPartitionGrid();
}

// ── Log rendering ───────────────────────────────────────────────────────────

function classifyLine(line) {
  if (line.startsWith('$ ')) return 'cmd';
  if (PROGRESS_LINE.test(line)) return line.includes('✗') ? 'err' : line.includes('↷') ? 'dim' : 'ok';
  if (/not ok |❌|✖|\bERROR\b|npm ERR!|failed to solve|Error:/.test(line)) return 'err';
  if (/⚠️|\bWARN\b|deprecat/i.test(line)) return 'warn';
  if (/✅|✔|🎉|\bDONE\b/.test(line)) return 'ok';
  if (/^#\d+ \[/.test(line)) return 'step';
  if (/^#\d+ (CACHED|DONE|sha256:|resolve|transferring|naming|exporting|writing)/.test(line)) return 'dim';
  if (line.startsWith('■')) return 'warn';
  return '';
}

function isNearBottom() {
  const { scrollTop, scrollHeight, clientHeight } = el.log;
  return scrollHeight - scrollTop - clientHeight < 40;
}

let programmaticScroll = false;

function scrollToBottom() {
  programmaticScroll = true;
  el.log.scrollTop = el.log.scrollHeight;
  requestAnimationFrame(() => {
    programmaticScroll = false;
  });
}

function setAutoScroll(value) {
  state.autoScroll = value;
  el.autoscroll.checked = value;
  if (value) scrollToBottom();
}

function appendLines(lines, times = []) {
  if (!lines.length) return;
  let gridChanged = false;
  lines.forEach((line, i) => {
    gridChanged = trackLine(line, times[i]) || gridChanged;
  });
  if (times.length) state.lastOutputAt = times[times.length - 1];
  if (gridChanged) renderPartitionGrid();

  state.totalLines += lines.length;
  lines.forEach((text, i) => {
    // Passing tests only feed the counter unless "Show every test" is on.
    if (!state.showAllTests && /\[p\d+ · \d+\] [✓↷]/.test(text)) {
      state.hiddenTests++;
      return;
    }
    state.pendingRender.push({ text, at: times[i] });
  });
  renderLineCount();
  if (!state.renderScheduled) {
    state.renderScheduled = true;
    requestAnimationFrame(flushRender);
  }
}

function flushRender() {
  state.renderScheduled = false;
  let lines = state.pendingRender;
  state.pendingRender = [];
  if (!lines.length) return;
  el.logEmpty.classList.add('is-hidden');

  // Only the tail can ever be shown; skip building nodes we'd drop right away.
  if (lines.length > MAX_DOM_LINES) {
    state.droppedLines += state.renderedLines + lines.length - MAX_DOM_LINES;
    removeRenderedLines(state.renderedLines);
    lines = lines.slice(-MAX_DOM_LINES);
  }

  const fragment = document.createDocumentFragment();
  for (const { text, at } of lines) fragment.append(renderLine(text, at));
  el.log.append(fragment);
  state.renderedLines += lines.length;

  const overflow = state.renderedLines - MAX_DOM_LINES;
  if (overflow > 0) {
    removeRenderedLines(overflow);
    state.droppedLines += overflow;
  }
  updateDroppedNotice();

  renderLineCount();
  if (state.autoScroll) scrollToBottom();
}

// Gaps this long get flagged, so the silent stretch while partitions run is
// visible at a glance when scrolling back.
const LINE_GAP_MS = 30000;

function renderLine(text, at) {
  const div = document.createElement('div');
  const kind = classifyLine(text);
  div.className = kind ? `line line--${kind}` : 'line';

  const time = document.createElement('span');
  time.className = 'line__time';
  if (at && state.run.startedAt) {
    time.textContent = formatDuration(at - state.run.startedAt);
    const gap = state.prevLineAt ? at - state.prevLineAt : 0;
    time.title = `${new Date(at).toLocaleTimeString()} · +${formatDuration(gap)} since previous line`;
    if (gap >= LINE_GAP_MS) time.classList.add('line__time--gap');
    state.prevLineAt = at;
  }

  const body = document.createElement('span');
  body.className = 'line__text';
  body.textContent = text || ' ';

  div.append(time, body);
  const test = kind === 'err' ? failedTestName(text) : null;
  if (test) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'line__action';
    action.textContent = 'Filter';
    action.title = `Run only this test: ${test}`;
    action.addEventListener('click', () => filterTo(test));
    div.append(action);
  }
  return div;
}

// "<module>: <test name>" of a failed test, from its progress line or its TAP
// `not ok` line (`not ok 12 Chrome 120.0 - [45 ms] - Exam Partition 3 - …`).
const NOT_OK_LINE = /not ok \d+ .*? - Exam Partition \d+ - (.*?)(?: # .*)?$/;

function failedTestName(line) {
  const progress = line.match(PROGRESS_LINE);
  if (progress) return progress[3] === '✗' ? progress[4] : null;
  return line.match(NOT_OK_LINE)?.[1] ?? null;
}

function filterTo(test) {
  el.filter.value = test;
  updatePreview();
  el.filter.scrollIntoView({ block: 'nearest' });
  el.filter.focus();
}

function renderLineCount() {
  el.lineCount.textContent =
    `${state.totalLines.toLocaleString()} lines` +
    (state.hiddenTests ? ` · ${state.hiddenTests.toLocaleString()} passing tests not shown` : '');
}

function removeRenderedLines(count) {
  let removed = 0;
  let node = el.log.querySelector('.line');
  while (node && removed < count) {
    const next = node.nextElementSibling;
    node.remove();
    node = next;
    removed++;
  }
  state.renderedLines -= removed;
}

function updateDroppedNotice() {
  let notice = el.log.querySelector('.log__notice');
  if (!state.droppedLines) {
    notice?.remove();
    el.log.style.removeProperty('--line-offset');
    return;
  }
  if (!notice) {
    notice = document.createElement('div');
    notice.className = 'log__notice';
    el.log.insertBefore(notice, el.logEmpty.nextSibling);
  }
  notice.textContent = `… ${state.droppedLines.toLocaleString()} earlier lines hidden. Use "Download log" for the full output.`;
  el.log.style.setProperty('--line-offset', String(state.droppedLines));
}

function clearLogView() {
  el.log.querySelectorAll('.line, .log__notice').forEach((node) => node.remove());
  state.pendingRender = [];
  state.prevLineAt = null;
  state.renderedLines = 0;
  state.droppedLines = 0;
  el.log.style.removeProperty('--line-offset');
  el.logEmpty.classList.toggle('is-hidden', Boolean(state.run.id));
}

function resetForRun(run) {
  clearLogView();
  state.totalLines = 0;
  state.hiddenTests = 0;
  state.runSeed = null;
  state.lastOutputAt = run.lastOutputAt ?? null;
  el.seedChip.classList.add('is-hidden');
  el.lineCount.textContent = '0 lines';
  resetPartitionGrid(run.params);
}

// ── Server communication ────────────────────────────────────────────────────

function applyState(run) {
  const previous = state.run.status;
  state.run = run;
  renderStatus();
  if (isActive(previous) && !isActive(run.status)) {
    settlePartitions(run.status);
    refreshCoverage();
    refreshDocker();
  }
}

function connectStream() {
  const source = new EventSource(`${API}/stream`);

  source.addEventListener('snapshot', (event) => {
    const { state: run, lines, times } = JSON.parse(event.data);
    resetForRun(run);
    state.run = run;
    if (!run.id) el.logEmpty.classList.remove('is-hidden');
    state.lastOutputAt = run.lastOutputAt ?? null;
    appendLines(lines, times);
    renderStatus();
    settlePartitions(run.status);
  });

  source.addEventListener('reset', (event) => {
    const run = JSON.parse(event.data);
    resetForRun(run);
    applyState(run);
    setAutoScroll(true);
  });

  source.addEventListener('lines', (event) => {
    const { id, lines, times } = JSON.parse(event.data);
    // A server started before per-line times existed sends none; fall back to arrival time.
    if (id === state.run.id) appendLines(lines, times || lines.map(() => Date.now()));
  });

  source.addEventListener('status', (event) => {
    applyState(JSON.parse(event.data));
  });
}

async function refreshCoverage() {
  try {
    const res = await fetch(`${API}/state`);
    const data = await res.json();
    setDisabled(el.coverageBtn, !data.coverageAvailable);
    if (data.builds) {
      state.builds = data.builds;
      renderBuildInfo();
      updateControls();
    }
  } catch {
    /* server gone; the stream will reconnect */
  }
}

async function stopDockerVm() {
  const ok = window.confirm(
    `This stops Docker: every running container (not only versionrunner's) goes down until you start it again.\n\n${state.docker.stopCommand}\n\nContinue?`
  );
  if (!ok) return;
  hideErrors();
  state.resizing = true;
  renderMemoryBanner();
  updateControls();
  try {
    const res = await fetch(`${API}/docker/stop`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (data.docker) state.docker = data.docker;
    if (!res.ok) {
      const detail = data.errors ? data.errors.join(' ') : data.output;
      showErrors([detail || `Request failed with ${res.status}.`], 'Could not stop the Docker VM');
    }
  } catch (error) {
    showErrors([`Could not reach the versionrunner server: ${error.message}`], 'Could not stop the Docker VM');
  } finally {
    state.resizing = false;
    renderMemoryBanner();
    updateControls();
  }
}

function showErrors(errors, title = "Can't start the run") {
  el.errorTitle.textContent = title;
  el.errorText.textContent = errors.join(' ');
  el.errorWrap.classList.remove('is-hidden');
}

function hideErrors() {
  el.errorWrap.classList.add('is-hidden');
}

// Docker mode: shown before a run when the VM is under the server's minimum,
// and after a run the server diagnosed as out-of-memory (`hint`).
// Local mode: shown when a running Docker VM holds memory the Mac needs, and
// after an out-of-memory local run.
function renderMemoryBanner() {
  const hint = state.run.hint?.kind === 'oom' && !isActive(state.run.status) ? state.run.hint : null;
  const docker = state.docker;
  const local = hint ? hint.mode === 'local' : state.mode === 'local';
  // A VM holding a third of the Mac's RAM or more is worth mentioning before a local run.
  const vmHogging = Boolean(docker?.reachable && docker.memGb >= docker.hostMemGb / 3);
  // A build on this Mac spares the VM the build, the stage that needs the memory.
  const show = hint || (local ? vmHogging : docker?.low && !el.hostBuildSwitch.checked);
  if (!show || state.memoryBannerDismissed) {
    el.oomWrap.classList.add('is-hidden');
    return;
  }

  let text;
  if (hint) {
    const what = hint.killedCommand ? `${hint.killedCommand} was killed` : 'A process was killed';
    el.oomTitle.textContent = 'Out of memory';
    if (local) {
      text = `${what}${hint.heapOom ? ': the Node heap ran out' : ' by macOS'}.`;
      if (vmHogging) text += ` The Docker VM is holding ${docker.memGb} of your ${docker.hostMemGb} GB.`;
    } else {
      const cause = hint.heapOom ? 'the Node heap ran out' : 'the OOM killer stopped it (exit 137)';
      const ramGb = hint.ramGb ?? docker?.memGb;
      const ram = ramGb != null ? ` The container saw ${ramGb} GB.` : '';
      const fix =
        hint.stage === 'build'
          ? ' The app build runs alone before any partition, so increase the memory of the Docker VM first.'
          : ' Increase the memory of the Docker VM.';
      text = `${what}: ${cause}.${ram}${fix}`;
    }
  } else if (local) {
    el.oomTitle.textContent = 'Docker VM is holding memory';
    text = `The Docker VM keeps ${docker.memGb} of your ${docker.hostMemGb} GB while it runs, which a local run may need. Stop it if you are not using Docker.`;
  } else {
    el.oomTitle.textContent = 'Docker VM is low on memory';
    text = `Docker has ${docker.memGb} GB (under ${docker.minMemGb} GB), so the app build may be OOM-killed.`;
  }

  const jobs = hint ? hint.jobs : Number(el.jobs.value) || state.config.defaultJobs;
  const suggestedJobs = Math.max(1, Math.floor(jobs / 2));
  if (jobs > 1) text += ' Fewer parallel jobs also lowers the peak during the test partitions.';
  el.oomText.textContent = text;
  el.oomJobsBtn.textContent = `Use jobs=${suggestedJobs}`;
  el.oomJobsBtn.dataset.jobs = String(suggestedJobs);
  el.oomJobsBtn.classList.toggle('is-hidden', jobs <= 1);

  const vessel = Boolean(docker?.vessel);
  const canResize = vessel && !local;
  const canStop = vessel && local && vmHogging;
  el.oomCommand.textContent = canResize ? docker.resizeCommand : canStop ? docker.stopCommand : '';
  el.oomCommand.classList.toggle('is-hidden', !canResize && !canStop);
  el.oomCopyBtn.classList.toggle('is-hidden', !canResize && !canStop);
  el.oomResizeBtn.classList.toggle('is-hidden', !canResize);
  el.oomStopBtn.classList.toggle('is-hidden', !canStop);
  for (const button of [el.oomResizeBtn, el.oomStopBtn]) {
    setLoading(button, state.resizing);
    setDisabled(button, state.resizing || isActive(state.run.status));
  }

  el.oomWrap.classList.remove('is-hidden');
}

async function refreshDocker() {
  try {
    const res = await fetch(`${API}/docker`);
    state.docker = await res.json();
  } catch {
    state.docker = null;
  }
  renderMemoryBanner();
}

async function resizeDockerVm() {
  const docker = state.docker;
  const ok = window.confirm(
    `This restarts Docker: every running container (not only versionrunner's) is stopped, and the VM is recreated.\n\n${docker.resizeCommand}\n\nContinue?`
  );
  if (!ok) return;
  hideErrors();
  state.resizing = true;
  renderMemoryBanner();
  updateControls();
  try {
    const res = await fetch(`${API}/docker/resize`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (data.docker) state.docker = data.docker;
    if (res.ok) {
      state.memoryBannerDismissed = !state.docker?.low;
      // vessel exits 0 even when it ignores the sizing flags.
      if (state.docker?.low) {
        showErrors([`The VM restarted but Docker still reports ${state.docker.memGb} GB. Check \`vessel compat status\`.`], 'Resize had no effect');
      }
    } else {
      const detail = data.errors ? data.errors.join(' ') : (data.output || '').split('\n').slice(-6).join(' ');
      showErrors([detail || `Request failed with ${res.status}.`], 'Resize failed');
    }
  } catch (error) {
    showErrors([`Could not reach the versionrunner server: ${error.message}`], 'Resize failed');
  } finally {
    state.resizing = false;
    renderMemoryBanner();
    updateControls();
  }
}

function renderBuildInfo() {
  const build = state.builds[state.mode];
  const where = MODE_LABELS[state.mode];
  if (!build) {
    el.buildInfo.textContent = `No ${where} build yet. Build or Build + Run makes one; Run reuses it.`;
    return;
  }
  const parts = [`${where}: built ${new Date(build.builtAt).toLocaleString()}`, `coverage ${build.coverage ? 'on' : 'off'}`];
  if (state.mode === 'container') parts.push(build.host ? 'on this Mac' : 'in Docker', build.ref ? `ref ${build.ref}` : 'working tree', build.platform);
  el.buildInfo.textContent = parts.join(' · ');
}

async function startRun(step = 'all') {
  hideErrors();
  const params = readParams(step);
  setDisabled(el.runBtn, true);
  // Warns, never blocks: a small VM may still get through a partition subset.
  state.memoryBannerDismissed = false;
  await refreshDocker();
  try {
    const res = await fetch(`${API}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showErrors(data.errors || [`Request failed with ${res.status}.`]);
    }
  } catch (error) {
    showErrors([`Could not reach the versionrunner server: ${error.message}`]);
  } finally {
    updateControls();
  }
}

async function stopRun() {
  setDisabled(el.stopBtn, true);
  try {
    await fetch(`${API}/stop`, { method: 'POST' });
  } catch (error) {
    showErrors([`Could not reach the versionrunner server: ${error.message}`]);
  }
}

async function loadConfig() {
  const res = await fetch(`${API}/config`);
  applyConfig(await res.json());
}

// ── Saved fields ────────────────────────────────────────────────────────────

// Seed, jobs and split are kept across reloads; the git ref per project, since
// branches differ between repositories; the project itself once opened.
const STORAGE = {
  fields: 'versionrunner:fields',
  project: 'versionrunner:project',
  ref: (root) => `versionrunner:ref:${root}`,
};
const SAVED_FIELDS = { seed: el.seed, jobs: el.jobs, split: el.split };
// URL parameters over saved values, e.g. ?seed=1234&jobs=2&split=8.
// `partitions` is the UI's name for the split.
const URL_FIELDS = { seed: 'seed', jobs: 'jobs', split: 'split', partitions: 'split' };

function readStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function saveFields() {
  const values = {};
  for (const [name, field] of Object.entries(SAVED_FIELDS)) values[name] = String(field.value ?? '').trim();
  localStorage.setItem(STORAGE.fields, JSON.stringify(values));
  const root = state.config.project?.root;
  if (root) localStorage.setItem(STORAGE.ref(root), JSON.stringify(String(el.ref.value ?? '').trim()));
}

function restoreFields() {
  const values = { ...readStorage(STORAGE.fields) };
  const query = new URLSearchParams(window.location.search);
  let fromUrl = false;
  for (const [param, name] of Object.entries(URL_FIELDS)) {
    if (!query.has(param)) continue;
    values[name] = query.get(param).trim();
    fromUrl = true;
  }
  for (const [name, field] of Object.entries(SAVED_FIELDS)) {
    if (typeof values[name] === 'string') field.value = values[name];
  }
  if (fromUrl) saveFields();
  updatePreview();
}

function applyConfig(config) {
  state.config = { ...state.config, ...config };
  const { project } = state.config;
  el.project.value = project?.display ?? '';
  const savedRef = project ? readStorage(STORAGE.ref(project.root)) : null;
  el.ref.value = typeof savedRef === 'string' ? savedRef : '';
  setOptions(el.projectOptions, (config.recentProjects || []).map((dir) => ({ value: dir })));
  el.projectHint.textContent = project
    ? `Ember app: ${project.appPath}${config.currentBranch ? ` · branch ${config.currentBranch}` : ''}`
    : 'Choose the project to run.';
  el.jobs.placeholder = `${state.config.defaultJobs} (default)`;
  el.split.placeholder = `${state.config.defaultSplit} (default)`;
  setOptions(el.refOptions, (config.refs || []).map((ref) => ({ value: ref.name, label: ref.when })));
  setDisabled(el.coverageBtn, !config.coverageAvailable);
  state.builds = config.builds || { container: null, local: null };
  el.hostBuildSwitch.checked = state.config.defaultHostBuild !== false;
  buildPartitionCheckboxes();
  if (!isActive(state.run.status)) resetPartitionGrid(null);
  setMode(state.mode);
  if (!project) showErrors(['Enter the project directory in Parameters and press Enter.'], 'No project selected');
}

// `quiet`: restoring the saved project at startup; the server's stays on failure
// (e.g. a run of it is in progress).
async function switchProject(path = String(el.project.value ?? '').trim(), { quiet = false } = {}) {
  if (!path || path === state.config.project?.display || path === state.config.project?.root) return;
  if (!quiet) hideErrors();
  try {
    const res = await fetch(`${API}/project`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (!quiet) showErrors(data.errors || [`Request failed with ${res.status}.`], "Can't open the project");
      return;
    }
    if (quiet) hideErrors();
    applyConfig(data);
    if (data.project) localStorage.setItem(STORAGE.project, JSON.stringify(data.project.root));
  } catch (error) {
    if (!quiet) showErrors([`Could not reach the versionrunner server: ${error.message}`], "Can't open the project");
  }
}

// ── Wiring ──────────────────────────────────────────────────────────────────

function wireEvents() {
  onClick(el.runBtn, () => startRun('all'));
  onClick(el.buildBtn, () => startRun('build'));
  onClick(el.testBtn, () => startRun('test'));
  onClick(el.stopBtn, stopRun);
  onClick(el.selectAll, () => setAllPartitions(true));
  onClick(el.selectNone, () => setAllPartitions(false));
  onClick(el.clearBtn, clearLogView);
  onClick(el.reuseSeed, () => {
    el.seed.value = state.runSeed;
    updatePreview();
    saveFields();
  });
  onClick(el.copyBtn, async () => {
    await navigator.clipboard.writeText(el.commandPreview.textContent);
    el.copyBtn.textContent = 'Copied';
    setTimeout(() => (el.copyBtn.textContent = 'Copy'), 1200);
  });

  el.project.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) switchProject();
  });
  el.project.addEventListener('input', (event) => {
    if (isOptionPick(event)) switchProject();
  });

  for (const field of [el.seed, el.jobs, el.split, el.ref, el.filter]) {
    field.addEventListener('input', () => {
      updatePreview();
      if (field !== el.filter) saveFields();
    });
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing && !isActive(state.run.status)) startRun('all');
    });
  }

  // The × inside a text field; hidden by CSS while the field is empty.
  for (const button of document.querySelectorAll('[data-clear]')) {
    const field = $(button.dataset.clear);
    onClick(button, () => {
      field.value = '';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.focus();
    });
  }

  onClick(el.errorClose, hideErrors);
  onClick(el.oomClose, () => {
    state.memoryBannerDismissed = true;
    renderMemoryBanner();
  });
  onClick(el.oomJobsBtn, () => {
    el.jobs.value = el.oomJobsBtn.dataset.jobs;
    updatePreview();
    saveFields();
  });
  onClick(el.oomCopyBtn, async () => {
    await navigator.clipboard.writeText(el.oomCommand.textContent);
    el.oomCopyBtn.textContent = 'Copied';
    setTimeout(() => (el.oomCopyBtn.textContent = 'Copy command'), 1200);
  });
  onClick(el.oomResizeBtn, resizeDockerVm);
  onClick(el.oomStopBtn, stopDockerVm);
  onClick(el.modeContainerBtn, () => setMode('container'));
  onClick(el.modeLocalBtn, () => setMode('local'));
  el.coverageSwitch.addEventListener('change', updatePreview);
  el.allTestsSwitch.addEventListener('change', () => {
    state.showAllTests = el.allTestsSwitch.checked;
  });

  el.amd64Switch.addEventListener('change', updatePreview);
  el.hostBuildSwitch.addEventListener('change', () => {
    updatePreview();
    renderMemoryBanner();
  });

  el.autoscroll.addEventListener('change', () => setAutoScroll(el.autoscroll.checked));

  // The test progress and hints below the log grow and shrink as partitions
  // come and go, resizing the log without any scroll event or new line.
  new ResizeObserver(() => {
    if (state.autoScroll) scrollToBottom();
  }).observe(el.log);

  // Scrolling up pauses auto-scroll; scrolling back to the bottom resumes it.
  el.log.addEventListener('scroll', () => {
    if (programmaticScroll) return;
    const atBottom = isNearBottom();
    if (state.autoScroll !== atBottom) {
      state.autoScroll = atBottom;
      el.autoscroll.checked = atBottom;
    }
  });

  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !isActive(state.run.status)) startRun('all');
  });
}

// ── Info tips ───────────────────────────────────────────────────────────────

// Each `.info-tip` holds an icon button and a `popover` tip, shown on hover or
// focus and placed next to the icon (data-placement: top, right or bottom).
const TIP_GAP = 8;

function placeTip(icon, tip, placement) {
  const anchor = icon.getBoundingClientRect();
  const { width, height } = tip.getBoundingClientRect();
  let left;
  let top;
  if (placement === 'right') {
    left = anchor.right + TIP_GAP;
    top = anchor.top + anchor.height / 2 - height / 2;
  } else {
    left = anchor.left + anchor.width / 2 - width / 2;
    top = placement === 'top' ? anchor.top - height - TIP_GAP : anchor.bottom + TIP_GAP;
  }
  const margin = 8;
  tip.style.left = `${Math.max(margin, Math.min(left, window.innerWidth - width - margin))}px`;
  tip.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - height - margin))}px`;
}

function wireTips() {
  document.querySelectorAll('.info-tip').forEach((wrap, i) => {
    const icon = wrap.querySelector('.info-tip__icon');
    const tip = wrap.querySelector('.tip');
    tip.id = `tip-${i}`;
    icon.setAttribute('aria-describedby', tip.id);
    const show = () => {
      if (tip.matches(':popover-open')) return;
      tip.showPopover();
      placeTip(icon, tip, wrap.dataset.placement);
    };
    const hide = () => {
      if (tip.matches(':popover-open')) tip.hidePopover();
    };
    icon.addEventListener('mouseenter', show);
    // A keyboard-focused icon keeps its tip; a clicked one doesn't.
    icon.addEventListener('mouseleave', () => {
      if (!icon.matches(':focus-visible')) hide();
    });
    icon.addEventListener('focus', show);
    icon.addEventListener('blur', hide);
    icon.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') hide();
    });
    // Inside a switch's <label>, a click on the icon must not toggle the switch.
    icon.addEventListener('click', (event) => event.preventDefault());
  });
  // A scroll would leave an open tip behind its icon.
  document.addEventListener('scroll', () => document.querySelectorAll('.tip:popover-open').forEach((tip) => tip.hidePopover()), true);
}

async function init() {
  wireTips();
  wireEvents();
  await loadConfig();
  const savedProject = readStorage(STORAGE.project);
  if (typeof savedProject === 'string') await switchProject(savedProject, { quiet: true });
  restoreFields();
  connectStream();
  refreshDocker();
}

init().catch((error) => {
  showErrors([`Failed to initialise: ${error.message}`]);
});
