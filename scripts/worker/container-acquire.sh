#!/bin/sh
# Entry point of the worker container (Dockerfile.worker): runs one acquisition and prints what an
# operator needs to see from outside. The container's disk is gone when it stops, so the run status
# and the end of each step log go to stdout, which `az container logs` still shows afterwards.
#
#   D365_ACQUISITION_CONFIG   acquisition.json (default /worker/config/acquisition.json)
#   D365_ACQUISITION_RUN_ID   the run id; letters, numbers, dots, underscores and hyphens
#   D365_WORKER_APP_ROOT      where the server is installed (default /app, as in the image)
#
# No secret is read or printed here: the acquire step reads the client secret itself, with the
# secret helper named in acquisition.json.
set -u

config="${D365_ACQUISITION_CONFIG:-/worker/config/acquisition.json}"
run_id="${D365_ACQUISITION_RUN_ID:-}"
if [ -z "$run_id" ]; then
  echo 'Set D365_ACQUISITION_RUN_ID.' >&2
  exit 2
fi
if [ ! -r "$config" ]; then
  echo "Cannot read $config. Mount acquisition.json there or set D365_ACQUISITION_CONFIG." >&2
  exit 2
fi

app="${D365_WORKER_APP_ROOT:-/app}"
runs_root=$(node -e 'process.stdout.write(String(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).runsRoot || ""))' "$config") || exit 2
if [ -z "$runs_root" ]; then
  echo "$config has no runsRoot." >&2
  exit 2
fi
run_dir="$runs_root/$run_id"
mkdir -p "$runs_root" || exit 2

# One line per phase: name, state, seconds, error.
print_phases() {
  node -e '
    const fs = require("node:fs");
    let status;
    try { status = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(0); }
    const line = Object.entries(status.phases || {}).map(([name, phase]) => {
      const end = phase.completedAt ? Date.parse(phase.completedAt) : Date.now();
      const seconds = phase.startedAt ? ` ${Math.round((end - Date.parse(phase.startedAt)) / 1000)}s` : "";
      return `${name}=${phase.state}${seconds}`;
    }).join(" ");
    console.log(`${new Date().toISOString()} ${status.state}: ${line}`);
  ' "$run_dir/status.json"
}

free_space() {
  df -Pk "$runs_root" 2>/dev/null | awk 'NR == 2 { printf "%.0f GB free of %.0f GB on %s\n", $4 / 1048576, $2 / 1048576, $6 }'
}

echo "Acquisition run $run_id, $(node --version), $(pwsh -NoLogo -NoProfile -Command '"PowerShell " + $PSVersionTable.PSVersion' 2>/dev/null || echo 'PowerShell missing')"
free_space

node "$app/dist/src/index.js" acquire --config "$config" --run-id "$run_id" &
child=$!
# A stop request goes to this shell; pass it on so the run cancels and cleans up.
trap 'kill -TERM "$child" 2>/dev/null' TERM INT

# Progress once a minute. The loop waits on its sleep so that stopping it leaves no process behind
# holding the output open.
(
  trap 'kill "$pause" 2>/dev/null; exit 0' TERM
  while :; do
    sleep 60 &
    pause=$!
    wait "$pause"
    print_phases
    free_space
  done
) &
watcher=$!

wait "$child"
code=$?
# A trapped signal ends `wait` early; wait again for the run's own exit code.
if kill -0 "$child" 2>/dev/null; then
  wait "$child"
  code=$?
fi
kill -TERM "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null

echo '--- run status'
print_phases
if [ -r "$run_dir/status.json" ]; then
  node -e '
    const status = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const { phases, ...rest } = status;
    console.log(JSON.stringify(rest));
    for (const [name, phase] of Object.entries(phases || {})) if (phase.error) console.log(`${name}: ${phase.error}`);
  ' "$run_dir/status.json"
fi
if [ "$code" -ne 0 ] && [ -d "$run_dir/logs" ]; then
  for log in "$run_dir"/logs/*.log; do
    [ -f "$log" ] || continue
    echo "--- $(basename "$log"), last lines"
    tail -n 40 "$log"
  done
fi
if [ "$code" -eq 0 ]; then echo 'ACQUISITION-OK'; else echo "ACQUISITION-FAILED (exit $code)"; fi
exit "$code"
