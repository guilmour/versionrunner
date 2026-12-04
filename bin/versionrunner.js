#!/usr/bin/env node
'use strict';

// Started via `npm exec --package …` / npx: npm puts that in npm_config_package & co.,
// and every nested `npx` (e.g. a project's postinstall) would inherit it and run
// versionrunner's package instead of its own bin. Start from a clean npm env.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('npm_')) delete process.env[key];
}

const path = require('node:path');
const { resolveProject } = require('../lib/project');
const { validateParams, MAX_SPLIT } = require('../lib/params');

const HELP = `versionrunner — run an Ember app's tests split in partitions, like CI.

Usage:
  versionrunner ui  [--project <dir>] [--port <n>]
  versionrunner run   [--project <dir>] [options]
  versionrunner build [--project <dir>] [options]
  versionrunner test  [--project <dir>] [options]

Commands:
  ui     Browser UI at http://localhost:4400 (VERSIONRUNNER_PORT or --port to change).
  run    Build the app, then run the suite on it, streaming the output here.
  build  Only build the app (container: the project image; local:
         tmp/versionrunner-dist). --coverage, --ref and --platform apply.
  test   Only run the suite, on the last build of --mode. The build decides
         coverage and platform.

Run options:
  --project <dir>       Project root (default: current directory). The Ember app is
                        found there or one level down (e.g. frontend/).
  --mode <m>            container (default): the Docker test image, like CI.
                        local: this machine, with the local browser.
  --seed <n>            Ember Exam random seed.
  --split <n>           Number of partitions, 1-${MAX_SPLIT} (default from the project config).
  --partitions "<n …>"  Only these partitions, e.g. "3 7".
  --jobs <n>            Partitions running at the same time.
  --filter "<text>"     Only the tests whose "<module>: <test name>" contains this
                        (QUnit --filter, case-insensitive), as one partition,
                        without coverage. E.g. "Integration | Component | foo: it renders".
  --ref <git-ref>       container only: build from \`git archive <ref>\` instead of the
                        working tree.
  --platform <p>        container only: linux/amd64 or linux/arm64 (default: native).
  --host-build          container only: build on this machine, in a copy of the app
  --no-host-build       with its own npm ci, and copy the build into the container
                        (default from the project config: on). Off builds in Docker.
  --coverage            Collect coverage (default: on in container, off in local).
  --no-coverage
  --progress            Print a line per finished test.

Project settings: versionrunner/projects/<dir name>.json or <project>/versionrunner.json.
`;

// `--key value`, `--key=value` and boolean `--flag` / `--no-flag`.
function parseArgs(argv) {
  const flags = new Set(['coverage', 'progress', 'help', 'host-build']);
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      out._.push(arg);
      continue;
    }
    const [rawKey, inline] = arg.slice(2).split(/=(.*)/s);
    if (rawKey.startsWith('no-') && flags.has(rawKey.slice(3))) {
      out[rawKey.slice(3)] = false;
    } else if (flags.has(rawKey)) {
      out[rawKey] = true;
    } else if (inline !== undefined) {
      out[rawKey] = inline;
    } else if (i + 1 < argv.length) {
      out[rawKey] = argv[++i];
    } else {
      throw new Error(`--${rawKey} needs a value.`);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || args.help || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  if (command === 'ui') {
    if (args.port) process.env.VERSIONRUNNER_PORT = args.port;
    require('../lib/server').start({ project: args.project ? path.resolve(args.project) : null });
    return null;
  }

  if (command === 'run' || command === 'build' || command === 'test') {
    const project = resolveProject(args.project || process.cwd());
    const { errors, params } = await validateParams(project, {
      step: { run: 'all', build: 'build', test: 'test' }[command],
      mode: args.mode,
      seed: args.seed,
      split: args.split,
      partitions: args.partitions,
      jobs: args.jobs,
      filter: args.filter,
      ref: args.ref,
      platform: args.platform,
      hostBuild: args['host-build'],
      coverage: args.coverage,
      progress: args.progress,
    });
    if (errors.length) {
      errors.forEach((error) => console.error(`✖ ${error}`));
      return 2;
    }
    console.log(`Project: ${project.root} (app: ${project.appPath || '.'})`);
    return require('../lib/runner').execute(project, params);
  }

  console.error(`Unknown command "${command}".\n`);
  process.stdout.write(HELP);
  return 2;
}

main().then(
  (code) => {
    if (code !== null) process.exitCode = code;
  },
  (error) => {
    console.error(`✖ ${error.message}`);
    process.exitCode = 2;
  },
);
