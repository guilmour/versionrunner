'use strict';

/*
 * Run parameters, validated the same way for the CLI and the UI. `params` only
 * holds what differs from the project's defaults, so the command shown and
 * copied stays short.
 */

const { git, readBuild, currentBuild } = require('./project');

const MAX_SPLIT = 64;
const MAX_FILTER = 500;
const MODES = ['container', 'local'];
// all: build, then run the tests. build: only build. test: only run the tests,
// on the last build of the mode.
const STEPS = ['all', 'build', 'test'];
const COMMANDS = { all: 'run', build: 'build', test: 'test' };
const PLATFORMS = ['linux/amd64', 'linux/arm64'];
// CI machines are usually amd64. On Apple Silicon that image runs under Rosetta,
// where the Alpine Chromium miscomputes floating point (0.5 + 0.25 === 0), so
// default to the native arch and let amd64 be forced.
const NATIVE_PLATFORM = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';

async function validateParams(project, body) {
  const errors = [];
  const params = {};
  const { config } = project;

  const mode = String(body.mode ?? 'container');
  if (!MODES.includes(mode)) errors.push(`Mode must be one of ${MODES.join(', ')}.`);
  params.mode = mode;

  const step = String(body.step ?? 'all');
  if (!STEPS.includes(step)) errors.push(`Step must be one of ${STEPS.join(', ')}.`);
  params.step = step;
  // Test settings mean nothing to a build; build settings come from the build
  // when only testing.
  const tests = step !== 'build';
  const builds = step !== 'test';
  if (step === 'test' && MODES.includes(mode) && !(await currentBuild(project, mode))) {
    errors.push(`No ${mode === 'local' ? 'local' : 'Docker'} build to run on: build first (Build, or \`versionrunner build\`).`);
  }

  // QUnit's filter: a case-insensitive substring of "<module>: <test name>".
  // The matching tests run as one partition, without coverage: other partitions
  // would match nothing (a QUnit failure), and a partial report would replace
  // the full one. So split, partitions, jobs and coverage don't apply.
  const filter = tests ? String(body.filter ?? '').trim() : '';
  if (filter) {
    if (filter.length > MAX_FILTER || /[\r\n\0]/.test(filter)) {
      errors.push(`Test filter must be a single line of up to ${MAX_FILTER} characters.`);
    } else {
      params.filter = filter;
    }
  }

  const seed = tests ? String(body.seed ?? '').trim() : '';
  if (seed) {
    if (!/^\d{1,10}$/.test(seed)) errors.push('Seed must be a positive integer.');
    else params.seed = seed;
  }

  let split = config.split;
  const rawSplit = params.filter || !tests ? '' : String(body.split ?? '').trim();
  if (rawSplit) {
    const n = Number(rawSplit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_SPLIT) {
      errors.push(`Partitions must be an integer between 1 and ${MAX_SPLIT}.`);
    } else {
      split = n;
      if (n !== config.split) params.split = String(n);
    }
  }

  const jobs = params.filter || !tests ? '' : String(body.jobs ?? '').trim();
  if (jobs) {
    const n = Number(jobs);
    // More jobs than partitions is harmless: the script launches only what exists.
    if (!Number.isInteger(n) || n < 1 || n > MAX_SPLIT) errors.push(`Jobs must be an integer between 1 and ${MAX_SPLIT}.`);
    else if (n !== config.jobs) params.jobs = String(n);
  }

  // A space-separated string (CLI) or an array (UI); empty means all of them.
  const rawPartitions = params.filter || !tests
    ? []
    : Array.isArray(body.partitions)
      ? body.partitions
      : String(body.partitions ?? '').trim().split(/[\s,]+/).filter(Boolean);
  const partitions = rawPartitions.map(Number);
  if (partitions.some((p) => !Number.isInteger(p) || p < 1 || p > split)) {
    errors.push(`Selected partitions must be integers between 1 and ${split}.`);
  } else if (!params.filter && tests && Array.isArray(body.partitions) && !partitions.length) {
    errors.push('Select at least one partition.');
  } else if (partitions.length) {
    const unique = [...new Set(partitions)].sort((a, b) => a - b);
    if (unique.length < split) params.partition = unique.join(' ');
  }

  const defaultCoverage = config[mode === 'local' ? 'local' : 'container'].coverage;
  if (builds && !params.filter && typeof body.coverage === 'boolean' && body.coverage !== defaultCoverage) params.coverage = body.coverage;

  if (body.progress) params.progress = true;

  if (mode === 'local' || !builds) return { errors, params };

  if (typeof body.hostBuild === 'boolean' && body.hostBuild !== Boolean(config.container.hostBuild)) params.hostBuild = body.hostBuild;

  const platform = String(body.platform ?? '').trim();
  if (platform) {
    if (!PLATFORMS.includes(platform)) errors.push(`Platform must be one of ${PLATFORMS.join(', ')}.`);
    else if (platform !== NATIVE_PLATFORM) params.platform = platform;
  }

  const ref = String(body.ref ?? '').trim();
  if (ref) {
    if (!/^[\w./@^~{}-]{1,200}$/.test(ref) || ref.startsWith('-')) {
      errors.push('Git ref contains invalid characters.');
    } else if ((await git(project, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) === null) {
      errors.push(`Git ref "${ref}" does not resolve to a commit in ${project.root}.`);
    } else {
      params.ref = ref;
    }
  }

  return { errors, params };
}

// The fully resolved settings a run executes with. `coverage` is whether the
// tests collect it; `buildCoverage` whether the build instruments for it.
function effective(project, params) {
  const { config } = project;
  const step = params.step || 'all';
  const local = params.mode === 'local';
  const filter = params.filter || '';
  // Running on an existing build takes its coverage and platform.
  const build = step === 'test' ? readBuild(project, params.mode) || {} : null;
  const buildCoverage = build ? Boolean(build.coverage) : filter ? false : params.coverage ?? config[local ? 'local' : 'container'].coverage;
  return {
    step,
    mode: params.mode,
    seed: params.seed || '',
    split: filter ? 1 : Number(params.split) || config.split,
    partitions: filter ? '' : params.partition || '',
    jobs: filter ? 1 : Number(params.jobs) || config.jobs,
    buildCoverage,
    coverage: filter ? false : buildCoverage,
    filter,
    progress: Boolean(params.progress),
    platform: (build ? build.platform : params.platform) || NATIVE_PLATFORM,
    ref: build ? '' : params.ref || '',
    // Container only: built on the host, run in a container of the deps image.
    hostBuild: !local && (build ? Boolean(build.host) : params.hostBuild ?? Boolean(config.container.hostBuild)),
  };
}

// `versionrunner run` arguments reproducing `params`.
function cliArgs(project, params) {
  const args = [COMMANDS[params.step || 'all'], '--project', project.root, '--mode', params.mode];
  if (params.seed) args.push('--seed', params.seed);
  if (params.split) args.push('--split', params.split);
  if (params.partition) args.push('--partitions', params.partition);
  if (params.jobs) args.push('--jobs', params.jobs);
  if (params.filter) args.push('--filter', params.filter);
  if (params.ref) args.push('--ref', params.ref);
  if (params.platform) args.push('--platform', params.platform);
  if (params.hostBuild === true) args.push('--host-build');
  if (params.hostBuild === false) args.push('--no-host-build');
  if (params.coverage === true) args.push('--coverage');
  if (params.coverage === false) args.push('--no-coverage');
  if (params.progress) args.push('--progress');
  return args;
}

function displayCommand(args) {
  const home = process.env.HOME;
  const quote = (a) => (/[\s"'$]/.test(a) ? `"${a.replace(/(["$\\])/g, '\\$1')}"` : a);
  return ['versionrunner', ...args.map((a) => quote(home && a.startsWith(`${home}/`) ? `~${a.slice(home.length)}` : a))].join(' ');
}

module.exports = { MAX_SPLIT, MAX_FILTER, MODES, STEPS, PLATFORMS, NATIVE_PLATFORM, validateParams, effective, cliArgs, displayCommand };
