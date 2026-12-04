# versionrunner

![versionrunner](public/screenshot.png)


Runs an Ember app's test suite split in partitions (ember-exam), the way CI does, from a CLI or a browser UI. It keeps everything it needs here, so a project needs no script, Dockerfile or Makefile target of its own.

- **Docker (container) mode** runs the partitions in a container with headless Chromium. By default (**Build on this Mac**, `container.hostBuild`) the app is built on this machine, in a copy of it with its own `npm ci` (`.cache/workspaces/<project>`), and copied into a container of an image holding only the dependencies: faster, and the Docker VM needs no memory for the build. Off (`--no-host-build`), the app is built inside Docker (`docker/Dockerfile`), like CI.
- **Local mode** runs the same partitions on this machine with your browser, on a build in `<app>/tmp/versionrunner-dist`.

Building and testing are separate steps: `run` (the UI's **Build + Run**) does both, `build` (**Build**) only builds, and `test` (**Run**) only runs the tests on the last build of the mode, so they can be rerun without rebuilding. The last build per mode is recorded in `.cache/builds/<project>.json`; its coverage setting applies to the runs on it, since instrumentation happens at build time.

## Setup

```sh
cd versionrunner
npm install
npm link               # optional: puts `versionrunner` on your PATH
```

Requirements: Node 20.11+, git, Docker (container mode), Chrome (local mode).

The UI is styled with Tailwind CSS. The compiled `public/app.css` is committed, so running needs no build step. After changing classes in `public/index.html` or `public/app.js`, or `ui/app.css`, rebuild it with `npm run build:css` (or `make css`); `npm run watch:css` rebuilds on every save.

## Use

```sh
versionrunner ui --project ~/gits/libreflix-ui        # http://localhost:4400
versionrunner run --project ~/gits/libreflix-ui --mode local --split 4 --partitions "1 3" --progress
versionrunner run --project ~/gits/libreflix-ui --seed 1234 --partitions 7   # reproduce a CI partition
versionrunner build --project ~/gits/libreflix-ui                              # build only
versionrunner test --project ~/gits/libreflix-ui --filter "Unit | Helper | foo"  # tests only, on that build
versionrunner help
```

Without `--project`, the current directory is used (and the UI falls back to the most recent project). The UI's **Project** field switches projects and remembers recent ones.

| Option | |
|---|---|
| `--mode container\|local` | Default `container`. |
| `--seed N` | Ember Exam random seed. |
| `--split N` | Number of partitions (1–64). A CI seed reproduces the same partitions only with CI's split. |
| `--partitions "3 7"` | Run only these. |
| `--jobs N` | Partitions at the same time; a freed slot starts the next partition. |
| `--filter "<text>"` | Only the tests whose `<module>: <test name>` contains it (QUnit filter), as one partition, without coverage. |
| `--ref <git-ref>` | Container only: build from `git archive <ref>` instead of the working tree. |
| `--host-build` / `--no-host-build` | Container only: build on this machine (default) or in Docker. |
| `--platform linux/amd64\|linux/arm64` | Container only. Defaults to the native arch: on Apple Silicon the amd64 image runs under Rosetta, where the Alpine Chromium miscomputes floating point (`0.5 + 0.25 === 0`). |
| `--coverage` / `--no-coverage` | Defaults: on in container (like CI), off in local. Build setting: `test` uses the build's. |
| `--progress` | A line per finished test: `[p3 · 412] ✓ <test> (5 ms)`. Always on from the UI. |

## Project settings

The Ember app is found at the project root or one directory down (`frontend/` first). Settings merge, in increasing precedence: the defaults in `lib/project.js`, `projects/<project dir name>.json` here, and `versionrunner.json` in the project.

```json
{
  "appDir": "frontend",
  "jobs": 4,
  "split": 16,
  "container": {
    "baseImage": "docker.com/node:20-alpine-dev",
    "setup": "cp -rf .test.ember-cli .ember-cli",
    "coverage": true,
    "hostBuild": true
  },
  "local": { "browser": "Chrome", "coverage": false }
}
```

- `container.baseImage` needs Node, bash and Chromium (testem's `launch_in_ci`).
- `container.setup` runs in the app directory after `npm ci` and the sources are copied (in the workspace for a build on this Mac).
- `container.hostBuild` (default `true`): build on this Mac. What can still differ from CI: this Mac's Node version (a warning shows when the major differs from the image's) and its case-insensitive file system (an import with the wrong case builds here and fails in CI).
- Per-partition coverage checks need the app's `config/coverage.js` to read `COVERAGE_FOLDER` (`coverageFolder: process.env.COVERAGE_FOLDER || 'coverage'`) with `parallel: true`. Without it, coverage still merges but cannot be verified per partition.

`projects/libreflix-ui.json` is the preset for libreflix-ui.

## What the UI adds

- Live log over SSE, a status grid per partition, the run's seed (one click to reuse it), log download, **Stop** (SIGTERM to the whole process group, SIGKILL after 10 s).
- Test progress: `7,412 / ~16,100 · 46%`, with the total estimated from past runs with the same split (`.cache/totals/<project>.json`), the last finished test per running partition, and a flag on a partition that has not finished a test for a minute. The log gets only failing tests unless **Show every test** is on.
- Memory: warns before a Docker run when the Docker VM is under 10 GB (with **Resize Docker VM** for Vessel), before a Local run when a running VM holds a third of the Mac's RAM or more (**Stop Docker VM**), and after a run killed for memory. `VERSIONRUNNER_VM_CPUS`, `VERSIONRUNNER_VM_MEMORY` and `VERSIONRUNNER_MIN_MEM_GB` tune it.
- Coverage: **Open coverage report** serves the last report: `.cache/coverage/<project>` (Docker) or `<app>/coverage` (Local).

## Layout

| Path | |
|---|---|
| `bin/versionrunner.js` | CLI: `ui`, `run`, `build`, `test`, `help`. |
| `lib/project.js` | Project and app detection, settings. |
| `lib/params.js` | Parameter validation shared by the CLI and the UI; builds the `versionrunner run` command. |
| `lib/runner.js` | Executes a run: build, test, or both (container or local). |
| `lib/server.js` | UI server: static files, `/api/*`, `/coverage/*`. |
| `public/` | UI: plain HTML and JS, styled with Tailwind CSS. `public/app.css` is generated from `ui/app.css` and committed. |
| `ui/app.css` | Tailwind source: theme and the few component classes (buttons, fields, log lines). |
| `scripts/run-tests.sh` | Partition runner, run in the app directory (in the image or on the host). |
| `docker/Dockerfile` | Build image; the runner script arrives as a base64 build arg (and again on stdin for `docker run`, so script changes need no rebuild). `Dockerfile.dockerignore` keeps `node_modules` and build output out of the context. |
| `.cache/` | Recent projects, test totals, last builds, container coverage reports (git-ignored). |

## License

Copyright (C) 2026 Guilmour Rossi

versionrunner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. See [LICENSE](LICENSE) for the full text.
