'use strict';

/*
 * Executes a run, streaming everything to this process's stdout/stderr. A run
 * builds, tests, or both (build, then test on that build):
 *
 *   container: build: docker build of docker/Dockerfile with the app as context
 *              (or `git archive <ref>:<app>` on stdin) into the project image.
 *              test: `docker run` of that image, then the coverage report
 *              copied out of the container into .cache/coverage/<project>.
 *              With hostBuild, the build happens on the host instead, in a
 *              copy of the app with its own `npm ci` (the workspace), next to
 *              an image of the app's dependencies; test copies the workspace's
 *              sources and build into a container of that image.
 *   local:     scripts/run-tests.sh in the app directory, with the local browser.
 *
 * A successful build is recorded (project.buildsFile) for later test-only runs.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { RUNNER_DIR, CACHE_DIR, writeBuild } = require('./project');
const { effective } = require('./params');

const SCRIPT = path.join(RUNNER_DIR, 'scripts', 'run-tests.sh');
const DOCKERFILE = path.join(RUNNER_DIR, 'docker', 'Dockerfile');
// BuildKit clips a step's output at 2 MiB by default, and only the daemon can
// change that, so builds go through a dedicated docker-container builder.
// `docker buildx rm versionrunner` applies a changed limit on the next run.
const BUILDER = 'versionrunner';
const STEP_LOG_MAX_BYTES = 10 * 1024 * 1024;
// Docker's 64 MB default /dev/shm crashes Chromium on large pages.
const SHM_SIZE = '2g';
// What the build context leaves out, left out of the workspace alike. Excluded
// paths also survive `rsync --delete`: the workspace keeps its node_modules,
// dist and tmp (Broccoli's cache) between builds.
const WORKSPACE_EXCLUDES = fs
  .readFileSync(path.join(RUNNER_DIR, 'docker', 'Dockerfile.dockerignore'), 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'));
// Container entry: a host build's instrumentation records the workspace's
// absolute paths, so they resolve to /code for the coverage report. The current
// script arrives on stdin, so a script change needs no rebuild; `cat` takes all
// of it before bash starts, leaving the tests nothing to read.
const CONTAINER_ENTRY =
  'if [ -n "${VERSIONRUNNER_SOURCE_ROOT:-}" ]; then mkdir -p "$(dirname "$VERSIONRUNNER_SOURCE_ROOT")" && ln -sfn /code "$VERSIONRUNNER_SOURCE_ROOT"; fi; ' +
  'cat > /tmp/versionrunner-tests && exec bash /tmp/versionrunner-tests';

function shellJoin(parts) {
  const quote = (a) => (/[\s"'$&|;<>]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a);
  return parts.map(quote).join(' ');
}

function announce(file, args) {
  console.log(`$ ${shellJoin([file, ...args])}`);
}

// Resolves with the exit code; a signal counts as failure.
function run(file, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: 'inherit', ...options });
    child.on('error', (error) => {
      console.error(`❌ Could not start ${file}: ${error.message}`);
      resolve(127);
    });
    child.on('close', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

// `from | to`, resolving with `to`'s exit code, or `from`'s when it failed.
function runPiped([fromFile, fromArgs, fromOptions = {}], [toFile, toArgs, toOptions = {}]) {
  console.log(`$ ${shellJoin([fromFile, ...fromArgs])} | ${shellJoin([toFile, ...toArgs])}`);
  return new Promise((resolve) => {
    let fromCode = 0;
    const from = spawn(fromFile, fromArgs, { stdio: ['ignore', 'pipe', 'inherit'], ...fromOptions });
    const to = spawn(toFile, toArgs, { stdio: ['pipe', 'inherit', 'inherit'], ...toOptions });
    from.stdout.pipe(to.stdin);
    to.stdin.on('error', () => {});
    from.on('error', (error) => {
      console.error(`❌ Could not start ${fromFile}: ${error.message}`);
      fromCode = 127;
      to.stdin.end();
    });
    from.on('close', (code) => {
      if (code) {
        console.error(`❌ ${fromFile} exited with code ${code}.`);
        fromCode = code;
      }
    });
    to.on('error', (error) => {
      console.error(`❌ Could not start ${toFile}: ${error.message}`);
      resolve(127);
    });
    to.on('close', (code) => resolve(fromCode || (code ?? 1)));
  });
}

// Runs `file args` with scripts/run-tests.sh on stdin.
function runWithScript(file, args) {
  console.log(`$ ${shellJoin([file, ...args])} < scripts/run-tests.sh`);
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('error', (error) => {
      console.error(`❌ Could not start ${file}: ${error.message}`);
      resolve(127);
    });
    child.on('close', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
    child.stdin.on('error', () => {});
    child.stdin.end(fs.readFileSync(SCRIPT));
  });
}

// stdout of a command, or null when it fails.
function capture(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { maxBuffer: 1024 * 1024, ...options }, (error, stdout) => resolve(error ? null : stdout.trim()));
  });
}

function hashOf(parts) {
  const hash = crypto.createHash('sha256');
  for (const part of parts) hash.update(`${part.length}:`).update(part);
  return hash.digest('hex').slice(0, 16);
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function majorOf(version) {
  return version?.match(/v?(\d+)\./)?.[1] ?? null;
}

async function ensureBuilder() {
  if ((await run('docker', ['buildx', 'inspect', BUILDER], { stdio: 'ignore' })) === 0) return 0;
  const args = [
    'buildx', 'create', '--name', BUILDER, '--driver', 'docker-container',
    '--driver-opt', `env.BUILDKIT_STEP_LOG_MAX_SIZE=${STEP_LOG_MAX_BYTES}`,
    '--driver-opt', 'env.BUILDKIT_STEP_LOG_MAX_SPEED=-1',
  ];
  announce('docker', args);
  return run('docker', args, { stdio: ['ignore', 'ignore', 'inherit'] });
}

// `docker buildx build` of a Dockerfile target into the local image store,
// where `docker run` finds it. `context` is a directory, or '-' for a tar on
// stdin from `git archive <ref>`.
async function buildImage(project, settings, { target, tag, buildArgs, labels = {}, context }) {
  const code = await ensureBuilder();
  if (code !== 0) return code;
  const args = ['buildx', 'build', '--builder', BUILDER, '--load', '--platform', settings.platform, '--target', target, '--progress=plain', '-f', DOCKERFILE, '-t', tag];
  for (const [key, value] of Object.entries(labels)) args.push('--label', `${key}=${value}`);
  const shown = [...args];
  for (const [key, value] of Object.entries(buildArgs)) {
    args.push('--build-arg', `${key}=${value}`);
    // The script is kilobytes of base64: show that it is passed, not its content.
    shown.push('--build-arg', key === 'RUNNER_SCRIPT' ? `${key}=<scripts/run-tests.sh>` : `${key}=${value}`);
  }
  if (context === '-') {
    const treeish = project.appPath ? `${settings.ref}:${project.appPath}` : settings.ref;
    return runPiped(['git', ['-C', project.root, 'archive', '--format=tar', treeish]], ['docker', [...args, '-']]);
  }
  announce('docker', [...shown, context]);
  return run('docker', [...args, context]);
}

function buildContainer(project, settings) {
  const { config } = project;
  return buildImage(project, settings, {
    target: 'build',
    tag: project.imageTag,
    buildArgs: {
      BASE_IMAGE: config.container.baseImage,
      SETUP: config.container.setup || '',
      RUNNER_SCRIPT: fs.readFileSync(SCRIPT).toString('base64'),
      COVERAGE: settings.buildCoverage ? 'true' : 'false',
    },
    context: settings.ref ? '-' : project.appDir,
  });
}

// ── Host build ──────────────────────────────────────────────────────────────

// The workspace mirrors the app (or `git archive <ref>`), minus the excludes.
async function syncWorkspace(project, settings) {
  const ws = project.workspaceDir;
  fs.mkdirSync(ws, { recursive: true });
  let source = project.appDir;
  let temp = null;
  try {
    if (settings.ref) {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      temp = fs.mkdtempSync(path.join(CACHE_DIR, 'archive-'));
      const treeish = project.appPath ? `${settings.ref}:${project.appPath}` : settings.ref;
      const code = await runPiped(['git', ['-C', project.root, 'archive', '--format=tar', treeish]], ['tar', ['-x', '-C', temp]]);
      if (code !== 0) return code;
      source = temp;
    }
    const args = ['-a', '--delete', ...WORKSPACE_EXCLUDES.map((pattern) => `--exclude=/${pattern}`), `${source}/`, `${ws}/`];
    announce('rsync', args);
    return await run('rsync', args);
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}

// `npm ci` in the workspace, skipped while the manifests and Node are unchanged.
async function installWorkspace(project, nodeVersion) {
  const ws = project.workspaceDir;
  const stampFile = `${ws}.npm-stamp`;
  const stamp = hashOf([nodeVersion || '', ...['package.json', 'package-lock.json', '.npmrc'].map((name) => readIfExists(path.join(ws, name)))]);
  if (readIfExists(stampFile) === stamp && fs.existsSync(path.join(ws, 'node_modules'))) {
    console.log('Workspace dependencies unchanged: skipping npm ci.');
    return 0;
  }
  console.log(`$ cd ${ws}`);
  announce('npm', ['ci']);
  // CI=true like the Dockerfile: projects skip their CI-only (often network-bound) install hooks.
  const code = await run('npm', ['ci'], { cwd: ws, env: { ...process.env, CI: 'true' } });
  if (code === 0) fs.writeFileSync(stampFile, stamp);
  else fs.rmSync(stampFile, { force: true });
  return code;
}

// The deps image, rebuilt only when what `npm ci` depends on changed.
async function ensureDepsImage(project, settings) {
  const ws = project.workspaceDir;
  const { baseImage } = project.config.container;
  const hash = hashOf([baseImage, settings.platform, ...['package.json', 'package-lock.json', '.npmrc'].map((name) => readIfExists(path.join(ws, name)))]);
  const current = await capture('docker', ['image', 'inspect', '--format', '{{index .Config.Labels "versionrunner.deps"}}', project.depsImageTag]);
  if (current === hash) {
    console.log(`Dependencies image ${project.depsImageTag} is up to date.`);
    return 0;
  }
  return buildImage(project, settings, {
    target: 'deps',
    tag: project.depsImageTag,
    buildArgs: { BASE_IMAGE: baseImage },
    labels: { 'versionrunner.deps': hash },
    context: ws,
  });
}

async function hostBuild(project, settings) {
  const ws = project.workspaceDir;
  let code = await syncWorkspace(project, settings);
  if (code !== 0) return code;
  code = await ensureDepsImage(project, settings);
  if (code !== 0) return code;

  // A different Node major can build differently than CI: say so, don't block.
  const [hostNode, imageNode] = await Promise.all([
    capture('node', ['--version']),
    capture('docker', ['run', '--rm', '--platform', settings.platform, '--entrypoint', 'node', project.depsImageTag, '--version']),
  ]);
  if (hostNode && imageNode && majorOf(hostNode) !== majorOf(imageNode)) {
    console.log(`⚠️  Building with Node ${hostNode} on this Mac; the image (and CI) has Node ${imageNode}. A build that differs from CI's is possible.`);
  }

  code = await installWorkspace(project, hostNode);
  if (code !== 0) return code;
  const setup = project.config.container.setup;
  if (setup) {
    console.log(`$ cd ${ws}`);
    announce('sh', ['-c', setup]);
    code = await run('sh', ['-c', setup], { cwd: ws });
    if (code !== 0) return code;
  }
  console.log(`$ cd ${ws}`);
  console.log(`$ CI=true VERSIONRUNNER_STEP=build ${shellJoin(['bash', SCRIPT])}`);
  return run('bash', [SCRIPT], {
    cwd: ws,
    env: { ...process.env, CI: 'true', VERSIONRUNNER_STEP: 'build', BUILD_DIR: 'dist', COVERAGE: settings.buildCoverage ? 'true' : 'false' },
  });
}

// A host build's instrumentation records the workspace's absolute paths, and
// ember-cli-code-coverage maps a file to app/… only when path.relative(root, …)
// stays inside root (/code), comparing strings: a symlink can't satisfy it, and
// every file is dropped (0/0). So the build names /code instead. Idempotent.
function relocateBuildPaths(project) {
  const from = `${project.workspaceDir}/`;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (/\.(js|map)$/.test(entry.name)) {
        const text = fs.readFileSync(file, 'utf8');
        if (text.includes(from)) fs.writeFileSync(file, text.split(from).join('/code/'));
      }
    }
  };
  const dist = path.join(project.workspaceDir, 'dist');
  if (fs.existsSync(dist)) walk(dist);
}

// ── Tests in a container ────────────────────────────────────────────────────

async function testContainer(project, settings) {
  const host = settings.hostBuild;
  const env = {
    VERSIONRUNNER_STEP: 'test',
    PARALLEL_JOBS: String(settings.jobs),
    TOTAL_PARTITIONS: String(settings.split),
    PARTITIONS: settings.partitions,
    RANDOM_SEED: settings.seed,
    COVERAGE: settings.coverage ? 'true' : 'false',
    PROGRESS: settings.progress ? '1' : '',
    TEST_FILTER: settings.filter,
    VERSIONRUNNER_SOURCE_ROOT: host ? project.workspaceDir : '',
  };
  // Same name every run: a leftover from an interrupted run is removed first.
  // Kept after exit for the coverage report; Stop removes it.
  const container = `${project.imageTag}-run`;
  await run('docker', ['rm', '-f', container], { stdio: 'ignore' });
  // --init forwards Stop's SIGTERM to the script.
  const args = ['--init', '-i', '--name', container, '--platform', settings.platform, '--shm-size', SHM_SIZE];
  for (const [key, value] of Object.entries(env)) args.push('-e', `${key}=${value}`);
  args.push(host ? project.depsImageTag : project.imageTag, 'sh', '-c', CONTAINER_ENTRY);

  let code;
  if (host) {
    // The workspace's sources and build over the image's /code, keeping the
    // image's node_modules (Linux) rather than the workspace's (macOS).
    relocateBuildPaths(project);
    announce('docker', ['create', ...args]);
    code = await run('docker', ['create', ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (code === 0) {
      code = await runPiped(
        ['tar', ['-c', '--no-xattrs', '--exclude', './node_modules', '--exclude', './tmp', '-C', project.workspaceDir, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }],
        ['docker', ['cp', '-', `${container}:/code`]],
      );
    }
    if (code === 0) code = await runWithScript('docker', ['start', '-a', '-i', container]);
  } else {
    code = await runWithScript('docker', ['run', ...args]);
  }

  if (code === 0 && settings.coverage) {
    const out = project.coverageDirs.container;
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    announce('docker', ['cp', `${container}:/code/coverage`, out]);
    code = await run('docker', ['cp', `${container}:/code/coverage`, out]);
  }
  await run('docker', ['rm', '-f', container], { stdio: 'ignore' });
  return code;
}

function localScript(project, settings, step) {
  const env = {
    ...process.env,
    VERSIONRUNNER_STEP: step,
    TEST_LAUNCH: project.config.local.browser || '',
    BUILD_DIR: path.relative(project.appDir, project.localBuildDir),
    COVERAGE: (step === 'build' ? settings.buildCoverage : settings.coverage) ? 'true' : 'false',
    PARALLEL_JOBS: String(settings.jobs),
    TOTAL_PARTITIONS: String(settings.split),
    PARTITIONS: settings.partitions,
    RANDOM_SEED: settings.seed,
    PROGRESS: settings.progress ? '1' : '',
    TEST_FILTER: settings.filter,
  };
  console.log(`$ cd ${project.appDir}`);
  console.log(`$ VERSIONRUNNER_STEP=${step} ${shellJoin(['bash', SCRIPT])}`);
  return run('bash', [SCRIPT], { cwd: project.appDir, env });
}

const STEPS = {
  container: {
    build: (project, settings) => (settings.hostBuild ? hostBuild(project, settings) : buildContainer(project, settings)),
    test: testContainer,
  },
  local: { build: (project, settings) => localScript(project, settings, 'build'), test: (project, settings) => localScript(project, settings, 'test') },
};

async function execute(project, params) {
  const settings = effective(project, params);
  const { build, test } = STEPS[settings.mode === 'local' ? 'local' : 'container'];
  if (settings.step !== 'test') {
    const code = await build(project, settings);
    if (code !== 0) return code;
    writeBuild(project, settings.mode, {
      builtAt: Date.now(),
      coverage: settings.buildCoverage,
      ref: settings.ref,
      platform: settings.mode === 'local' ? '' : settings.platform,
      host: settings.hostBuild,
    });
    const where = settings.mode === 'local' ? '' : settings.hostBuild ? ', on this Mac' : ', in Docker';
    console.log(`✅ Build recorded (coverage ${settings.buildCoverage ? 'on' : 'off'}${settings.ref ? `, ref ${settings.ref}` : ''}${where}).`);
    if (settings.step === 'build') return 0;
  }
  return test(project, settings);
}

module.exports = { execute };
