'use strict';

/*
 * A project is any directory holding an Ember app (ember-cli-build.js), either
 * at its root or one level down (e.g. `frontend/`). Its settings come from, in
 * increasing precedence:
 *
 *   1. DEFAULTS below
 *   2. versionrunner/projects/<project dir name>.json  (presets kept here, so
 *      the project itself needs no file)
 *   3. <project>/versionrunner.json                     (optional, in the project)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const RUNNER_DIR = path.resolve(__dirname, '..');
// The Mac app sets VERSIONRUNNER_CACHE_DIR: its bundle is not writable.
const CACHE_DIR = process.env.VERSIONRUNNER_CACHE_DIR || path.join(RUNNER_DIR, '.cache');

const DEFAULTS = {
  // Ember app directory, relative to the project root. Detected when null.
  appDir: null,
  // Partitions run at the same time, and how many ways the suite is split.
  jobs: 4,
  split: 16,
  container: {
    // Must have Node, bash and Chromium (testem's launch_in_ci default).
    baseImage: 'docker.com/node:20-alpine-dev',
    // Shell run in the app dir after `npm ci` and the sources are copied.
    setup: '',
    coverage: true,
    // Build on the host, in a copy of the app with its own `npm ci`
    // (.cache/workspaces/<project>), and copy the result into the container.
    // Faster, and the Docker VM needs no memory for the build.
    hostBuild: true,
  },
  local: {
    // Passed to `ember exam --launch`.
    browser: 'Chrome',
    coverage: false,
  },
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Invalid JSON in ${file}: ${error.message}`);
  }
}

function merge(base, override) {
  if (!override) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value) ? merge(base[key] || {}, value) : value;
  }
  return out;
}

function isEmberApp(dir) {
  return fs.existsSync(path.join(dir, 'ember-cli-build.js')) && fs.existsSync(path.join(dir, 'package.json'));
}

function detectAppDir(root) {
  if (isEmberApp(root)) return '.';
  const children = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map((entry) => entry.name)
    .sort((a, b) => (a === 'frontend' ? -1 : b === 'frontend' ? 1 : a.localeCompare(b)));
  return children.find((name) => isEmberApp(path.join(root, name))) || null;
}

// A short, filesystem-safe name for caches and the Docker image tag.
function slugFor(root) {
  return path.basename(root).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[-.]+/, '') || 'project';
}

function resolveProject(dir) {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Project directory not found: ${root}`);
  }
  const slug = slugFor(root);
  const config = merge(merge(DEFAULTS, readJson(path.join(RUNNER_DIR, 'projects', `${slug}.json`))), readJson(path.join(root, 'versionrunner.json')));
  const appRel = config.appDir || detectAppDir(root);
  if (!appRel) {
    throw new Error(`No Ember app in ${root}: expected ember-cli-build.js there or one directory down. Set "appDir" in versionrunner.json.`);
  }
  const appDir = path.resolve(root, appRel);
  if (!isEmberApp(appDir)) throw new Error(`${appDir} is not an Ember app (no ember-cli-build.js / package.json).`);
  return {
    root,
    name: path.basename(root),
    slug,
    appDir,
    // Path of the app inside the repo, for `git archive <ref>:<appPath>`.
    appPath: path.relative(root, appDir).split(path.sep).join('/'),
    config,
    imageTag: `versionrunner-${slug}`,
    // Dependencies only, for runs on a host build.
    depsImageTag: `versionrunner-${slug}-deps`,
    // The app copy a host build happens in.
    workspaceDir: path.join(CACHE_DIR, 'workspaces', slug),
    coverageDirs: {
      container: path.join(CACHE_DIR, 'coverage', slug),
      local: path.join(appDir, 'coverage'),
    },
    totalsFile: path.join(CACHE_DIR, 'totals', `${slug}.json`),
    buildsFile: path.join(CACHE_DIR, 'builds', `${slug}.json`),
    // On the host, `dist` may belong to a running `ember serve`.
    localBuildDir: path.join(appDir, 'tmp', 'versionrunner-dist'),
  };
}

// The last successful build per mode: { builtAt, coverage, ref, platform, host }. A
// run without a build step runs on it, with its coverage (instrumentation
// happens at build time).
function readBuild(project, mode) {
  try {
    return readJson(project.buildsFile)?.[mode] ?? null;
  } catch {
    return null;
  }
}

function writeBuild(project, mode, record) {
  let builds;
  try {
    builds = readJson(project.buildsFile) || {};
  } catch {
    builds = {};
  }
  builds[mode] = record;
  fs.mkdirSync(path.dirname(project.buildsFile), { recursive: true });
  fs.writeFileSync(project.buildsFile, JSON.stringify(builds, null, 2));
}

// The recorded build, if what it produced still exists.
async function currentBuild(project, mode) {
  const record = readBuild(project, mode);
  if (!record) return null;
  if (mode === 'local') return fs.existsSync(path.join(project.localBuildDir, 'index.html')) ? record : null;
  if (record.host && !fs.existsSync(path.join(project.workspaceDir, 'dist', 'index.html'))) return null;
  const found = await new Promise((resolve) => {
    const tag = record.host ? project.depsImageTag : project.imageTag;
    execFile('docker', ['image', 'inspect', '--format', '{{.Id}}', tag], (error) => resolve(!error));
  });
  return found ? record : null;
}

function git(project, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: project.root, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? null : stdout.trim());
    });
  });
}

module.exports = { RUNNER_DIR, CACHE_DIR, DEFAULTS, resolveProject, git, readBuild, writeBuild, currentBuild };
