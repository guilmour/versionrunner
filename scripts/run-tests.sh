#!/usr/bin/env bash
set -euo pipefail

# versionrunner's partition runner for an Ember app using ember-exam. Runs in
# the app directory, either inside the versionrunner test image (container
# mode) or on the host (local mode: macOS bash 3.2, the browser in TEST_LAUNCH).
# Every setting comes from the environment; versionrunner always sets them.
export COVERAGE="${COVERAGE:-true}"

# all: build, then test. build: only `ember build` into BUILD_DIR. test: only
# the partitions, on the build already in BUILD_DIR (made with the same COVERAGE:
# instrumentation happens at build time).
STEP="${VERSIONRUNNER_STEP:-all}"
case "$STEP" in
  all|build|test) ;;
  *) echo "❌ VERSIONRUNNER_STEP must be all, build or test (got \"$STEP\")."; exit 2 ;;
esac

TOTAL_PARTITIONS="${TOTAL_PARTITIONS:-16}"
PARALLEL_JOBS="${PARALLEL_JOBS:-2}"
# On the host, `dist` may belong to a running `ember serve`.
BUILD_DIR="${BUILD_DIR:-dist}"
# Browser for `ember exam --launch`; empty keeps testem's launch_in_ci.
TEST_LAUNCH="${TEST_LAUNCH:-}"
COVERAGE_DIR="coverage"
FAILED_PARTITIONS=()

# Space-separated subset of partitions to run (e.g. "3 7"), for reproducing a
# CI failure locally; empty runs all of them. Partition N holds exactly the
# tests it held in CI for the same seed only while the split matches CI's.
read -r -a SELECTED_PARTITIONS <<< "${PARTITIONS:-$(seq -s ' ' 1 $TOTAL_PARTITIONS)}"

# QUnit filter ("<module>: <test name>" substring); empty runs every test.
TEST_FILTER="${TEST_FILTER:-}"

# Report what this container actually gets. Buildagents are not uniform in which
# cgroup version they expose, and nproc reports host cores rather than the
# container's limit, so read every signal — PARALLEL_JOBS is only tunable
# against the real number. Note a CPU *limit* (--cpus) is expressed as a CFS
# quota, not as a cpuset, so checking cpuset alone reports nothing.
report_resources() {
  local cpuset quota nproc_n cores mem sys_mem raw period

  cpuset="none"
  if [ -f /sys/fs/cgroup/cpuset/cpuset.effective_cpus ]; then
    cpuset=$(tr , '\n' < /sys/fs/cgroup/cpuset/cpuset.effective_cpus | awk -F- '{if ($2=="") {c+=1} else {c+=$2-$1+1}} END {print c}')
  elif [ -f /sys/fs/cgroup/cpuset.cpus.effective ]; then
    cpuset=$(tr , '\n' < /sys/fs/cgroup/cpuset.cpus.effective | awk -F- '{if ($2=="") {c+=1} else {c+=$2-$1+1}} END {print c}')
  fi

  quota="none"
  if [ -f /sys/fs/cgroup/cpu.max ]; then
    raw=$(cat /sys/fs/cgroup/cpu.max)
    case "$raw" in
      max*) ;;
      *) quota=$(echo "$raw" | awk '{n=int($1/$2); print (n<1 ? 1 : n)}') ;;
    esac
  elif [ -f /sys/fs/cgroup/cpu/cpu.cfs_quota_us ] && [ -f /sys/fs/cgroup/cpu/cpu.cfs_period_us ]; then
    raw=$(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us)
    period=$(cat /sys/fs/cgroup/cpu/cpu.cfs_period_us)
    if [ "$raw" -gt 0 ]; then
      quota=$(awk -v q="$raw" -v p="$period" 'BEGIN {n=int(q/p); print (n<1 ? 1 : n)}')
    fi
  fi

  # macOS (make test-local) has neither nproc nor /proc/meminfo.
  if [ ! -r /proc/meminfo ]; then
    echo "Host resources: cores=$(sysctl -n hw.ncpu), RAM=$(sysctl -n hw.memsize | awk '{printf "%.1f", $1/1024^3}')GB"
    return
  fi

  nproc_n=$(nproc)
  cores=$nproc_n
  if [ "$cpuset" != "none" ] && [ "$cpuset" -lt "$cores" ]; then
    cores=$cpuset
  fi
  if [ "$quota" != "none" ] && [ "$quota" -lt "$cores" ]; then
    cores=$quota
  fi

  sys_mem=$(awk '/MemTotal/{print $2*1024}' /proc/meminfo)
  if [ -f /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
    mem=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes)
  elif [ -f /sys/fs/cgroup/memory.max ]; then
    mem=$(cat /sys/fs/cgroup/memory.max)
  else
    mem="max"
  fi
  # "max" means unlimited, and v1 uses a huge sentinel; clamp both to real RAM.
  case "$mem" in
    *[!0-9]*) mem=$sys_mem ;;
  esac
  if [ "$mem" -gt "$sys_mem" ]; then
    mem=$sys_mem
  fi

  echo "Container resources: cores=${cores} (cpuset=${cpuset}, quota=${quota}, nproc=${nproc_n}), RAM=$(awk -v b="$mem" 'BEGIN {printf "%.1f", b/1024^3}')GB"
}

report_resources

if [ "$STEP" != "test" ]; then
  # Build the app once, shared by all partitions
  rm -rf "$BUILD_DIR"
  echo "Building the app (coverage: $COVERAGE)..."
  npx ember build --environment=test --output-path="$BUILD_DIR"
  if [ "$STEP" = "build" ]; then
    echo "✅ Build ready in $BUILD_DIR."
    exit 0
  fi
elif [ ! -f "$BUILD_DIR/index.html" ]; then
  echo "❌ No build in $BUILD_DIR: build first."
  exit 1
fi

echo "Starting Ember Exam: partitions [${SELECTED_PARTITIONS[*]}] of $TOTAL_PARTITIONS, up to $PARALLEL_JOBS in parallel..."
if [ -n "$TEST_FILTER" ]; then
  echo "Test filter: $TEST_FILTER"
fi

# Generate a random seed so all partitions share the same test ordering.
# To reproduce a specific run: `versionrunner run --seed N` (RANDOM_SEED=N)
EXAM_SEED="${RANDOM_SEED:-$RANDOM}"
RANDOM_FLAG="--random=$EXAM_SEED"
echo "Ember Exam random seed: $EXAM_SEED (reproduce with: versionrunner run --seed $EXAM_SEED)"

# Clean up previous coverage data
rm -rf coverage

# `ember coverage-merge` globs <folder>_<hex>/coverage-final.json and silently
# skips a directory that lacks it, so check the file, not the directory.
coverage_landed() {
  local report
  for report in "$1"_*/coverage-final.json; do
    if [ -s "$report" ]; then
      return 0
    fi
  done
  # Apps whose config/coverage.js ignores COVERAGE_FOLDER write every partition
  # to coverage_<hex>; any report there is the best check available.
  if [ "$COVERAGE_FOLDER_SUPPORTED" != "true" ]; then
    for report in coverage_*/coverage-final.json; do
      if [ -s "$report" ]; then
        return 0
      fi
    done
  fi
  return 1
}

# Per-partition coverage folders need the app's config/coverage.js to read
# COVERAGE_FOLDER, e.g. `coverageFolder: process.env.COVERAGE_FOLDER || 'coverage'`.
COVERAGE_FOLDER_SUPPORTED=false
if grep -qs COVERAGE_FOLDER config/coverage.js; then
  COVERAGE_FOLDER_SUPPORTED=true
elif [ "$COVERAGE" = "true" ]; then
  echo "⚠️  config/coverage.js does not read COVERAGE_FOLDER: coverage cannot be checked per partition."
fi

# Echo testem's own diagnostics to stdout before the partition log is deleted,
# tagged with the partition so concurrent output stays attributable. Without
# this, the coverage-wait timeout is written only to a log that a successful
# retry removes.
report_testem_diagnostics() {
  grep -E '^\[testem\]' "$2" 2>/dev/null | sed "s/^/   [p$1] /" || true
}

# Live progress for Local CI (PROGRESS=1; CI leaves it off): one short line per
# finished test, parsed from the TAP lines testem writes to the partition log.
#   [p3 · 412] ✓ Unit | Helper | format-number: it formats zero (5 ms)
# The reader tails the log file on the side, never sits in the test's own pipe:
# if it dies (BuildKit's non-blocking stdout can fail a write with EAGAIN), the
# partition, its log and its result are unaffected.
start_progress() {
  PROGRESS_PIDFILE=""
  [ "${PROGRESS:-}" = "1" ] || return 0
  PROGRESS_PIDFILE="partition_$1.progress.pid"
  # stderr dropped: the subshell reports tail's expected SIGTERM on its way out.
  ( tail -n +1 -f "$2" & echo $! > "$PROGRESS_PIDFILE"; wait ) 2>/dev/null | awk -v p="$1" '
    /^(not )?ok [0-9]+ / {
      n++
      mark = ($1 == "ok") ? "✓" : "✗"
      if (mark == "✓" && / # (skip|SKIP|todo|TODO)/) mark = "↷"
      ms = ""
      if (match($0, /\[[0-9]+ ms\]/)) ms = " (" substr($0, RSTART + 1, RLENGTH - 5) " ms)"
      name = $0
      sub(/^.* - Exam Partition [0-9]+ - /, "", name)
      sub(/ # (skip|SKIP|todo|TODO).*$/, "", name)
      printf "[p%s · %d] %s %s%s\n", p, n, mark, name, ms
      fflush()
    }' &
}

stop_progress() {
  [ -n "${PROGRESS_PIDFILE:-}" ] || return 0
  # Let tail flush the last lines testem wrote before it goes.
  sleep 1
  [ -f "$PROGRESS_PIDFILE" ] && kill "$(cat "$PROGRESS_PIDFILE")" 2>/dev/null || true
  rm -f "$PROGRESS_PIDFILE"
}

# Run a single partition. Streams output to a log file so concurrent runs
# don't interleave stdout. On failure, prints a compact summary.
#
# Coverage handling: each partition writes to its own COVERAGE_FOLDER
# (e.g., p3-coverage_<hex>) via the env var honored by config/coverage.js.
# That lets us verify per-partition whether coverage actually landed and
# retry safely under parallelism (a neighbor's directory can never be
# mistaken for our own). Dirs are renamed to the standard `coverage_*`
# pattern before merge so `ember coverage-merge` picks them up.
run_partition() {
  local i=$1
  local log="partition_${i}.log"
  # Testem defaults to port 7357; give each partition its own port so
  # concurrent invocations don't collide with EADDRINUSE.
  local port=$((7357 + i))
  local coverage_folder="p${i}-coverage"
  local max_attempts=3
  local attempt=1

  while [ $attempt -le $max_attempts ]; do
    : > "$log"
    start_progress "$i" "$log"
    local status=0
    COVERAGE_FOLDER="$coverage_folder" \
      npx ember exam --split=$TOTAL_PARTITIONS --partition=$i --path=$BUILD_DIR --test-port=$port $RANDOM_FLAG ${TEST_LAUNCH:+--launch=$TEST_LAUNCH} ${TEST_FILTER:+"--filter=$TEST_FILTER"} > "$log" 2>&1 || status=$?
    stop_progress
    if [ $status -eq 0 ]; then
      report_testem_diagnostics "$i" "$log"
      if [ "$COVERAGE" != "true" ]; then
        echo "✅ Partition $i completed successfully."
        rm -f "$log"
        return 0
      fi
      # Backstop only: testem.js `after_tests` already blocks on this file.
      # Scoped to its own folder pattern, so concurrent neighbors don't
      # confuse us.
      if coverage_landed "$coverage_folder"; then
        echo "✅ Partition $i completed successfully."
        rm -f "$log"
        return 0
      fi
      if [ $attempt -lt $max_attempts ]; then
        echo "⚠️  Partition $i tests passed but coverage POST didn't land. Retrying ($attempt/$max_attempts)..."
        attempt=$((attempt + 1))
        continue
      fi
      echo "❌ Partition $i coverage POST failed after $max_attempts attempts."
      rm -f "$log"
      return 1
    fi

    # Test suite itself failed — no point retrying, dump log and give up.
    echo "❌ Partition $i failed!"
    echo "──── Partition $i failures ────"
    grep -E "^not ok " "$log" || true
    echo "──── Partition $i summary ────"
    grep -E "^# (tests|pass|fail|skip)" "$log" || true
    # Each failure's TAP diagnostic block, bounded. This used to be
    # `tail -n 300 "$log"`, but every test logs a ~40-line deprecation stack, so
    # 300 lines is >100KB — larger than the pipe buffer. BuildKit's stdout is
    # non-blocking, so with two partitions dumping at once that burst dies with
    # "tail: short write: Resource temporarily unavailable" and the diagnostics
    # are lost exactly when they are needed.
    echo "──── Partition $i failure details ────"
    { awk '
        /^not ok /  { show = 1; n = 0 }
        show        { print; n++ }
        show && (/^[[:space:]]+\.\.\.[[:space:]]*$/ || n >= 60) { show = 0 }
      ' "$log" | head -c 32768; } || true
    echo ""
    echo "──── end partition $i ────"
    rm -f "$log"
    return 1
  done
}

# Run partitions concurrently, up to PARALLEL_JOBS at a time: a slot freed by a
# finished partition starts the next one right away, instead of waiting for the
# slowest partition of a batch. macOS bash 3.2 has no `wait -n`, so poll the
# running pids (bash reaps a finished child, so `kill -0` fails for it, and
# keeps its status for `wait`).
RUNNING_PIDS=()
RUNNING_IDS=()
n=0
while [ $n -lt ${#SELECTED_PARTITIONS[@]} ] || [ ${#RUNNING_PIDS[@]} -gt 0 ]; do
  while [ ${#RUNNING_PIDS[@]} -lt $PARALLEL_JOBS ] && [ $n -lt ${#SELECTED_PARTITIONS[@]} ]; do
    i=${SELECTED_PARTITIONS[$n]}
    echo "Launching partition $i in background..."
    run_partition $i &
    RUNNING_PIDS+=($!)
    RUNNING_IDS+=($i)
    n=$((n + 1))
  done

  # Record failures without stopping the others.
  still_pids=()
  still_ids=()
  for k in "${!RUNNING_PIDS[@]}"; do
    if kill -0 "${RUNNING_PIDS[$k]}" 2>/dev/null; then
      still_pids+=("${RUNNING_PIDS[$k]}")
      still_ids+=("${RUNNING_IDS[$k]}")
    elif ! wait "${RUNNING_PIDS[$k]}"; then
      FAILED_PARTITIONS+=("${RUNNING_IDS[$k]}")
    fi
  done
  # bash 3.2 with `set -u` rejects "${empty[@]}"; the `+` form expands to nothing.
  RUNNING_PIDS=(${still_pids[@]+"${still_pids[@]}"})
  RUNNING_IDS=(${still_ids[@]+"${still_ids[@]}"})
  if [ ${#RUNNING_PIDS[@]} -ge $PARALLEL_JOBS ] || { [ ${#RUNNING_PIDS[@]} -gt 0 ] && [ $n -ge ${#SELECTED_PARTITIONS[@]} ]; }; then
    sleep 1
  fi
done

echo ""
if [ "$COVERAGE" != "true" ]; then
  if [ ${#FAILED_PARTITIONS[@]} -eq 0 ]; then
    echo "🎉 All ${#SELECTED_PARTITIONS[@]} test groups passed (coverage disabled)."
    exit 0
  fi
  echo "❌ Test execution completed with failures!"
  echo "Failed partitions number(s): ${FAILED_PARTITIONS[*]}"
  exit 1
fi

# Rename per-partition coverage dirs (p<i>-coverage_<hex>) to the standard
# `coverage_*` pattern so `ember coverage-merge` (which reads config/coverage.js
# with COVERAGE_FOLDER unset → defaults to 'coverage') finds them all.
for dir in p*-coverage_*; do
  [ -d "$dir" ] && mv "$dir" "coverage_${dir}"
done

# Merge coverage from all coverage_* directories
echo "Merging coverage data from all partitions using ember coverage-merge..."

COVERAGE_DIR_COUNT=$(find . -maxdepth 2 -type f -name "coverage-final.json" -path "./coverage_*" -size +0c | wc -l | tr -d ' ')
EXPECTED_REPORTS=${#SELECTED_PARTITIONS[@]}
echo "Found $COVERAGE_DIR_COUNT coverage reports (expected $EXPECTED_REPORTS)"

# Guard against silent data loss: if we're missing coverage from any
# partition, fail loud rather than shipping partial numbers to Sonar. Counts
# coverage-final.json, the only file `ember coverage-merge` reads — an empty
# or report-less directory would otherwise count as covered.
if [ "$COVERAGE_FOLDER_SUPPORTED" = "true" ] && [ "$COVERAGE_DIR_COUNT" -lt "$EXPECTED_REPORTS" ]; then
  echo "❌ Expected $EXPECTED_REPORTS coverage reports, only found $COVERAGE_DIR_COUNT."
  FAILED_PARTITIONS+=("coverage-count-mismatch")
fi

npx ember coverage-merge

echo "Coverage data merged successfully!"
echo "Reports generated in: $COVERAGE_DIR/"

echo "Removing unnecessary files."
cd coverage
rm -rf coverage_*
cd ..

echo ""
if [ ${#FAILED_PARTITIONS[@]} -eq 0 ]; then
  echo "🎉 All ${#SELECTED_PARTITIONS[@]} test groups were executed and coverage merged successfully!"
  exit 0
else
  echo "❌ Test execution completed with failures!"
  echo "Failed partitions number(s): ${FAILED_PARTITIONS[*]}"
  echo "Coverage data was still merged for analysis."
  exit 1
fi
