'use strict';

/*
 * versionrunner UI server: static UI, a JSON/SSE API, and one run at a time of
 * `versionrunner run` for the selected project, streamed to the browser.
 * Zero runtime dependencies (node:http + child_process).
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const { RUNNER_DIR, CACHE_DIR, resolveProject, git, currentBuild } = require('./project');
const { MAX_SPLIT, NATIVE_PLATFORM, validateParams, cliArgs, displayCommand } = require('./params');

const HOST = '127.0.0.1';
const PORT = Number(process.env.VERSIONRUNNER_PORT) || 4400;

const BIN = path.join(RUNNER_DIR, 'bin', 'versionrunner.js');
const PUBLIC_DIR = path.join(RUNNER_DIR, 'public');
const RECENTS_FILE = path.join(CACHE_DIR, 'recent-projects.json');
const MAX_RECENTS = 10;

const MAX_LINES = 200_000;
const KILL_GRACE_MS = 10_000;
const FLUSH_MS = 100;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

// ── Project ─────────────────────────────────────────────────────────────────

let project = null; // resolveProject() result for the selected project

function readRecents() {
  try {
    return JSON.parse(fs.readFileSync(RECENTS_FILE, 'utf8')).filter((dir) => typeof dir === 'string');
  } catch {
    return [];
  }
}

function rememberProject(root) {
  const recents = [root, ...readRecents().filter((dir) => dir !== root)].slice(0, MAX_RECENTS);
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(RECENTS_FILE, JSON.stringify(recents, null, 2));
  } catch {
    /* recents are a nicety */
  }
}

function selectProject(dir) {
  project = resolveProject(dir);
  rememberProject(project.root);
  return project;
}

// --project, else the current directory when it is an Ember project, else the
// most recent project that still resolves.
function pickInitialProject(dir) {
  const candidates = dir ? [dir] : [process.cwd(), ...readRecents()];
  for (const candidate of candidates) {
    try {
      return selectProject(candidate);
    } catch (error) {
      if (dir) throw error;
    }
  }
  return null;
}

async function listRefs() {
  const out = await git(project, [
    'for-each-ref',
    '--sort=-committerdate',
    '--count=60',
    '--format=%(refname:short)\t%(committerdate:relative)',
    'refs/heads',
    'refs/remotes/origin',
  ]);
  if (!out) return [];
  return out
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([name]) => name && name !== 'origin/HEAD' && name !== 'origin')
    .map(([name, when]) => ({ name, when }));
}

// ── Test totals ─────────────────────────────────────────────────────────────

// `[p3 · 412] ✓ …`, printed by run-tests-split.sh with PROGRESS=1 (BuildKit
// prefixes it with `#11 12.3 `).
const PROGRESS_LINE = /\[p(\d+) · (\d+)\] [✓✗↷]/;
// A partition that failed its tests still ran all of them; a crashed one did not
// print either line, so its partial count is never saved.
const PARTITION_DONE = /(?:✅ Partition (\d+) completed|❌ Partition (\d+) failed!)/;

function readTotals(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function saveTotals(file, split, lines) {
  const counts = new Map();
  const done = new Set();
  for (const line of lines) {
    const progress = line.match(PROGRESS_LINE);
    if (progress) {
      // A coverage retry restarts the count, so keep the latest, not the max.
      counts.set(progress[1], Number(progress[2]));
      continue;
    }
    const finished = line.match(PARTITION_DONE);
    if (finished) done.add(finished[1] || finished[2]);
  }
  const totals = readTotals(file);
  const forSplit = totals[split] || {};
  let changed = false;
  for (const p of done) {
    if (counts.has(p)) {
      forSplit[p] = counts.get(p);
      changed = true;
    }
  }
  if (!changed) return;
  totals[split] = forSplit;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(totals, null, 2));
  } catch {
    /* estimates are a nicety */
  }
}

// What the last runs counted for the partitions this run selected.
function expectedTotals(forProject, params) {
  // A filtered run holds an unknown share of the suite.
  if (params.filter) return { perPartition: {}, total: null };
  const split = Number(params.split) || forProject.config.split;
  const selected = params.partition ? params.partition.split(' ') : Array.from({ length: split }, (_, i) => String(i + 1));
  const known = readTotals(forProject.totalsFile)[split] || {};
  const perPartition = {};
  for (const p of selected) if (known[p]) perPartition[p] = known[p];
  const complete = selected.every((p) => known[p]);
  return {
    perPartition,
    total: complete ? selected.reduce((sum, p) => sum + known[p], 0) : null,
  };
}

// ── Run state ───────────────────────────────────────────────────────────────

let run = null; // { id, status, project, params, command, startedAt, finishedAt, exitCode, hint, expected, lines, times, child, stopRequested }
let runCounter = 0;
const clients = new Set();
let pendingLines = [];
let pendingTimes = [];
let flushTimer = null;

function publicState() {
  if (!run) return { status: 'idle' };
  const { id, status, params, command, startedAt, finishedAt, exitCode, hint, expected } = run;
  const lastOutputAt = run.times.length ? run.times[run.times.length - 1] : startedAt;
  return {
    id,
    status,
    project: run.project.root,
    params,
    command,
    startedAt,
    finishedAt,
    exitCode,
    hint,
    expected,
    lastOutputAt,
    lineCount: run.lines.length,
  };
}

// The report of the last run of the selected project; before any, whichever exists.
function coverageDir() {
  if (!project) return null;
  if (run && run.project.root === project.root) return run.project.coverageDirs[run.params.mode];
  const { container, local } = project.coverageDirs;
  return fs.existsSync(path.join(container, 'index.html')) ? container : local;
}

function coverageAvailable() {
  const dir = coverageDir();
  return Boolean(dir) && fs.existsSync(path.join(dir, 'index.html'));
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(payload);
}

function flushLines() {
  flushTimer = null;
  if (!pendingLines.length) return;
  broadcast('lines', { id: run.id, lines: pendingLines, times: pendingTimes });
  pendingLines = [];
  pendingTimes = [];
}

// Docker/BuildKit and npm emit ANSI escapes; the UI renders plain text.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

function pushLine(text) {
  const line = text.replace(ANSI, '');
  // Arrival time per line: partitions log to files and stay silent for minutes,
  // so the UI needs wall-clock times to show what is running and for how long.
  const now = Date.now();
  run.lines.push(line);
  run.times.push(now);
  if (run.lines.length > MAX_LINES) {
    run.lines.splice(0, run.lines.length - MAX_LINES);
    run.times.splice(0, run.times.length - MAX_LINES);
  }
  pendingLines.push(line);
  pendingTimes.push(now);
  if (!flushTimer) flushTimer = setTimeout(flushLines, FLUSH_MS);
}

function makeLineSplitter() {
  let rest = '';
  return {
    write(chunk) {
      const parts = (rest + chunk.toString('utf8')).split(/\r?\n|\r/);
      rest = parts.pop();
      parts.forEach(pushLine);
    },
    end() {
      if (rest) pushLine(rest);
      rest = '';
    },
  };
}

function setStatus(status) {
  run.status = status;
  flushLines();
  broadcast('status', publicState());
}

// ── Docker VM ───────────────────────────────────────────────────────────────

// Below this the app build alone gets OOM-killed (seen at ~8 GB).
const MIN_DOCKER_MEM_GB = Number(process.env.VERSIONRUNNER_MIN_MEM_GB) || 10;
const VM_CPUS = process.env.VERSIONRUNNER_VM_CPUS || '8';
const VM_MEMORY = process.env.VERSIONRUNNER_VM_MEMORY || '12G';
// Recreating the Vessel compat VM is the only way to resize it. `delete` keeps
// the persistent data (images, build cache) unless given --data. The sizing
// flags belong to `start`: placed before it, `vessel compat` silently ignores
// them and the VM comes back with the 4 CPU / 2 GB default.
const RESIZE_STEPS = [
  ['compat', 'stop'],
  ['compat', 'delete'],
  ['compat', 'start', '--cpus', VM_CPUS, '--memory', VM_MEMORY],
];
const RESIZE_COMMAND = RESIZE_STEPS.map((step) => `vessel ${step.join(' ')}`).join(' && ');
const RESIZE_TIMEOUT_MS = 5 * 60_000;

let resizing = false;

function exec(file, args, timeout = 15_000) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd: RUNNER_DIR, timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: `${stdout}${stderr}`.trim(), error });
    });
  });
}

async function dockerInfo() {
  const [info, vessel] = await Promise.all([
    exec('docker', ['info', '--format', '{{.MemTotal}} {{.NCPU}}']),
    exec('vessel', ['--version']),
  ]);
  const [mem, cpus] = info.ok ? info.output.split(/\s+/).map(Number) : [];
  const memGb = mem ? Math.round((mem / 1024 ** 3) * 10) / 10 : null;
  return {
    reachable: Boolean(mem),
    hostMemGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    memGb,
    cpus: cpus || null,
    minMemGb: MIN_DOCKER_MEM_GB,
    low: memGb != null && memGb < MIN_DOCKER_MEM_GB,
    vessel: vessel.ok,
    resizeCommand: RESIZE_COMMAND,
    stopCommand: 'vessel compat stop',
    resizing,
  };
}

async function resizeVm() {
  resizing = true;
  const log = [];
  try {
    for (const step of RESIZE_STEPS) {
      log.push(`$ vessel ${step.join(' ')}`);
      const result = await exec('vessel', step, RESIZE_TIMEOUT_MS);
      if (result.output) log.push(result.output);
      if (!result.ok) return { ok: false, output: log.join('\n') };
    }
    return { ok: true, output: log.join('\n') };
  } finally {
    resizing = false;
  }
}

// ── Failure diagnosis ───────────────────────────────────────────────────────

// CI machines usually have far more memory than a local Docker VM, and the
// kernel OOM killer surfaces only as a bare "Killed" and exit code 137.
// `bash` reports a killed job as "<script>: line N:  <pid> Killed  <command>".
// On macOS (test-local) it reads "Killed: 9".
const KILLED_JOB = /: line \d+:\s+\d+ Killed(?:: 9)?\s+(.+?)\s*$/;
const EXIT_137 = /exit code: 137\b/;
const NODE_HEAP_OOM = /JavaScript heap out of memory/;
const CONTAINER_RAM = /(?:Container|Host) resources: .*RAM=([\d.]+)GB/;

function diagnoseFailure(lines, params) {
  let killedCommand = null;
  let exit137 = false;
  let heapOom = false;
  let ramGb = null;
  for (const line of lines) {
    const killed = line.match(KILLED_JOB);
    if (killed) killedCommand = killed[1];
    if (EXIT_137.test(line)) exit137 = true;
    if (NODE_HEAP_OOM.test(line)) heapOom = true;
    const ram = line.match(CONTAINER_RAM);
    if (ram) ramGb = Number(ram[1]);
  }
  if (!killedCommand && !exit137 && !heapOom) return null;

  const jobs = Number(params.jobs) || run?.project.config.jobs || 4;
  return {
    kind: 'oom',
    mode: params.mode,
    // The app is built once, alone, before any partition starts, so fewer jobs
    // does not help that stage; it only lowers the peak once partitions run.
    stage: killedCommand && /ember build/.test(killedCommand) ? 'build' : killedCommand ? 'tests' : 'unknown',
    heapOom,
    killedCommand,
    ramGb,
    jobs,
    suggestedJobs: Math.max(1, Math.floor(jobs / 2)),
  };
}

function describeHint(hint) {
  const what = hint.killedCommand ? `\`${hint.killedCommand}\` was killed` : 'A process was killed';
  if (hint.mode === 'local') {
    const lines = [`⚠️  Out of memory: ${what}${hint.heapOom ? ' (Node heap exhausted)' : ' by macOS'}.`];
    lines.push('   A running Docker VM keeps its memory reserved; `vessel compat stop` frees it.');
    if (hint.jobs > 1) lines.push(`   Fewer parallel jobs also lowers the peak: --jobs ${hint.suggestedJobs} (was ${hint.jobs}).`);
    return lines;
  }
  const ram = hint.ramGb != null ? ` (the container saw ${hint.ramGb} GB)` : '';
  const lines = [`⚠️  Out of memory: ${what}${hint.heapOom ? ' (Node heap exhausted)' : ' by the OOM killer (exit 137)'}${ram}.`];
  if (hint.stage === 'build') {
    lines.push('   The app build runs alone before any partition, so increase the memory of the Docker VM first.');
  } else {
    lines.push('   Increase the memory of the Docker VM.');
  }
  lines.push(`   With Vessel (restarts Docker and every running container): ${RESIZE_COMMAND}`);
  if (hint.jobs > 1) {
    lines.push(`   Then run with fewer parallel jobs to lower the peak during the test partitions: --jobs ${hint.suggestedJobs} (was ${hint.jobs}).`);
  }
  return lines;
}

// ── Process control ─────────────────────────────────────────────────────────

const STEP_LABELS = { all: 'Build + Run', build: 'Build', test: 'Run' };

// The last build per mode, while what it produced still exists.
async function buildsPayload() {
  if (!project) return { container: null, local: null };
  const [container, local] = await Promise.all([currentBuild(project, 'container'), currentBuild(project, 'local')]);
  return { container, local };
}

function startRun(params) {
  const args = cliArgs(project, params);
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: project.root,
    // Own process group, so Stop can signal the CLI *and* docker build together.
    detached: true,
    // In the Mac app, process.execPath is Electron: run it as plain Node.
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  run = {
    id: ++runCounter,
    status: 'running',
    project,
    params,
    command: displayCommand(args),
    startedAt: Date.now(),
    finishedAt: null,
    exitCode: null,
    hint: null,
    expected: expectedTotals(project, params),
    lines: [],
    times: [],
    child,
    stopRequested: false,
  };
  pendingLines = [];
  pendingTimes = [];
  broadcast('reset', publicState());
  pushLine(`$ ${run.command}`);

  const out = makeLineSplitter();
  const err = makeLineSplitter();
  child.stdout.on('data', (c) => out.write(c));
  child.stderr.on('data', (c) => err.write(c));

  const thisRun = run;
  child.on('error', (error) => {
    pushLine(`❌ Failed to start versionrunner: ${error.message}`);
  });
  child.on('close', (code, signal) => {
    out.end();
    err.end();
    clearTimeout(thisRun.killTimer);
    thisRun.child = null;
    thisRun.exitCode = code;
    thisRun.finishedAt = Date.now();
    if (!thisRun.params.filter) saveTotals(thisRun.project.totalsFile, Number(thisRun.params.split) || thisRun.project.config.split, thisRun.lines);
    if (thisRun.stopRequested) {
      pushLine(`■ Stopped${signal ? ` (${signal})` : ''}.`);
      setStatus('stopped');
      cleanupContainers(thisRun.project);
    } else if (code === 0) {
      pushLine(`✔ ${STEP_LABELS[thisRun.params.step]} finished successfully.`);
      setStatus('passed');
    } else {
      pushLine(`✖ ${STEP_LABELS[thisRun.params.step]} exited with code ${code ?? signal}.`);
      thisRun.hint = diagnoseFailure(thisRun.lines, thisRun.params);
      if (thisRun.hint) describeHint(thisRun.hint).forEach(pushLine);
      setStatus('failed');
    }
  });
}

function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

function stopRun() {
  if (!run || !run.child || run.stopRequested) return false;
  run.stopRequested = true;
  pushLine('■ Stop requested — sending SIGTERM to versionrunner and docker build…');
  setStatus('stopping');
  const child = run.child;
  signalGroup(child, 'SIGTERM');
  run.killTimer = setTimeout(() => {
    if (run.child === child) {
      pushLine('■ Still running after 10s — sending SIGKILL.');
      signalGroup(child, 'SIGKILL');
    }
  }, KILL_GRACE_MS);
  return true;
}

// The runner's own cleanup never runs when the build is interrupted.
function cleanupContainers(forProject) {
  execFile('docker', ['rm', '-f', `${forProject.imageTag}-run`], () => {});
}

// ── HTTP ────────────────────────────────────────────────────────────────────

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 64 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function serveFile(res, root, relPath, { fallbackIndex = false } = {}) {
  const decoded = decodeURIComponent(relPath || '');
  let filePath = path.resolve(root, `.${path.sep}${decoded}`);
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.stat(filePath, (error, stat) => {
    if (!error && stat.isDirectory() && fallbackIndex) {
      filePath = path.join(filePath, 'index.html');
    } else if (error || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': MIME['.txt'] }).end('Not found');
      return;
    }
    fs.stat(filePath, (err2, stat2) => {
      if (err2 || !stat2.isFile()) {
        res.writeHead(404, { 'Content-Type': MIME['.txt'] }).end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': stat2.size,
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(filePath).pipe(res);
    });
  });
}

function openStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');
  // Replays the whole current log, so a reload picks up exactly where it was.
  res.write(`event: snapshot\ndata: ${JSON.stringify({ state: publicState(), lines: run ? run.lines : [], times: run ? run.times : [] })}\n\n`);
  clients.add(res);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(res);
  });
}

async function configPayload() {
  const home = os.homedir();
  const tilde = (dir) => (dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir);
  const base = {
    maxSplit: MAX_SPLIT,
    nativePlatform: NATIVE_PLATFORM,
    recentProjects: readRecents().map(tilde),
    coverageAvailable: coverageAvailable(),
  };
  if (!project) return { ...base, project: null };
  const { config } = project;
  return {
    ...base,
    project: {
      root: project.root,
      display: tilde(project.root),
      name: project.name,
      appPath: project.appPath || '.',
    },
    defaultJobs: config.jobs,
    defaultSplit: config.split,
    defaultCoverage: { container: config.container.coverage, local: config.local.coverage },
    defaultHostBuild: Boolean(config.container.hostBuild),
    localBrowser: config.local.browser,
    currentBranch: await git(project, ['rev-parse', '--abbrev-ref', 'HEAD']),
    refs: await listRefs(),
    builds: await buildsPayload(),
  };
}

async function handleApi(req, res, route) {
  if (route === '/config' && req.method === 'GET') {
    return sendJson(res, 200, await configPayload());
  }
  if (route === '/project' && req.method === 'POST') {
    if (run && run.child) return sendJson(res, 409, { errors: ['Wait for the current run to finish before switching projects.'] });
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 400, { errors: ['Invalid JSON body.'] });
    }
    const dir = String(body.path ?? '').trim().replace(/^~(?=$|\/)/, os.homedir());
    if (!dir) return sendJson(res, 422, { errors: ['Enter a project directory.'] });
    try {
      selectProject(dir);
    } catch (error) {
      return sendJson(res, 422, { errors: [error.message] });
    }
    return sendJson(res, 200, await configPayload());
  }
  if (route === '/state' && req.method === 'GET') {
    return sendJson(res, 200, {
      ...publicState(),
      coverageAvailable: coverageAvailable(),
      builds: await buildsPayload(),
    });
  }
  if (route === '/stream' && req.method === 'GET') {
    return openStream(req, res);
  }
  if (route === '/docker' && req.method === 'GET') {
    return sendJson(res, 200, await dockerInfo());
  }
  if (route === '/docker/stop' && req.method === 'POST') {
    if (run && run.child && run.params.mode === 'container') {
      return sendJson(res, 409, { errors: ['Stop the current container run first.'] });
    }
    if (resizing) return sendJson(res, 409, { errors: ['A resize is in progress.'] });
    const result = await exec('vessel', ['compat', 'stop'], RESIZE_TIMEOUT_MS);
    return sendJson(res, result.ok ? 200 : 500, { ok: result.ok, output: result.output, docker: await dockerInfo() });
  }
  if (route === '/docker/resize' && req.method === 'POST') {
    if (run && run.child) return sendJson(res, 409, { errors: ['Stop the current run before resizing the Docker VM.'] });
    if (resizing) return sendJson(res, 409, { errors: ['A resize is already in progress.'] });
    const result = await resizeVm();
    return sendJson(res, result.ok ? 200 : 500, { ...result, docker: await dockerInfo() });
  }
  if (route === '/run' && req.method === 'POST') {
    if (run && run.child) return sendJson(res, 409, { errors: ['A run is already in progress.'] });
    if (resizing) return sendJson(res, 409, { errors: ['The Docker VM is being resized.'] });
    if (!project) return sendJson(res, 422, { errors: ['Choose a project first.'] });
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 400, { errors: ['Invalid JSON body.'] });
    }
    // Always on from the UI: a line per finished test, for the live counter.
    const { errors, params } = await validateParams(project, { ...body, progress: true });
    if (errors.length) return sendJson(res, 422, { errors });
    // Re-check: validation awaited git, another request may have started meanwhile.
    if (run && run.child) return sendJson(res, 409, { errors: ['A run is already in progress.'] });
    startRun(params);
    return sendJson(res, 202, publicState());
  }
  if (route === '/stop' && req.method === 'POST') {
    return stopRun() ? sendJson(res, 202, publicState()) : sendJson(res, 409, { errors: ['Nothing to stop.'] });
  }
  if (route === '/log' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': MIME['.txt'],
      'Content-Disposition': `attachment; filename="versionrunner-${run ? `${run.project.slug}-${run.id}` : 0}.log"`,
    });
    return res.end(run ? run.lines.join('\n') + '\n' : '');
  }
  return sendJson(res, 404, { errors: ['Unknown endpoint.'] });
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, `http://${req.headers.host || HOST}`);

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname.slice('/api'.length)).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { errors: [error.message] });
    });
    return;
  }
  if (pathname === '/coverage') {
    res.writeHead(302, { Location: '/coverage/' }).end();
    return;
  }
  if (pathname.startsWith('/coverage/')) {
    const dir = coverageDir();
    if (!dir) return res.writeHead(404, { 'Content-Type': MIME['.txt'] }).end('No project selected');
    return serveFile(res, dir, pathname.slice('/coverage/'.length), { fallbackIndex: true });
  }
  if (pathname === '/') return serveFile(res, PUBLIC_DIR, 'index.html');
  return serveFile(res, PUBLIC_DIR, pathname.slice(1));
});

function shutdown() {
  if (run && run.child) {
    console.log('\nStopping the running versionrunner run…');
    signalGroup(run.child, 'SIGTERM');
    cleanupContainers(run.project);
  }
  process.exit(0);
}

function start({ project: dir } = {}) {
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    pickInitialProject(dir);
  } catch (error) {
    console.error(`✖ ${error.message}`);
    process.exit(2);
  }

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Try: versionrunner ui --port <n>`);
    } else {
      console.error(`Could not start versionrunner on ${HOST}:${PORT}: ${error.message}`);
    }
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    console.log(`versionrunner running at http://localhost:${PORT}/`);
    console.log(project ? `Project: ${project.root} (app: ${project.appPath || '.'})` : 'No project yet: choose one in the UI.');
  });
}

module.exports = { start, shutdown, server, diagnoseFailure, saveTotals, expectedTotals };
