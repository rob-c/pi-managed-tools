#!/bin/sh
# Print every busybox invocation this plugin depends on, with its real payload, so a
# change in the binary can be diffed against BUSYBOX-CONTRACT.md.
#
#   ./scripts/capture-busybox-contract.sh                  # uses <agent dir>/bin/busybox
#   BUSYBOX=/path/to/busybox ./scripts/capture-busybox-contract.sh
#
# Read-only: the only file it writes is a scratch directory it removes on exit.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
bb=${BUSYBOX:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/bin/busybox}

if [ ! -x "$bb" ]; then
	echo "FAIL: no busybox at $bb; set BUSYBOX=/path/to/busybox" >&2
	exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"

printf 'alpha\nbeta\ngamma\n' > f.txt
printf 'export function sum(xs) {\n\tlet total = 0;\n\treturn total + 1;\n}\n' > f.ts
printf 'alpha\0beta' > b.bin

# Run one probe: banner, exact argv, exit status, payload.
probe() {
	label=$1
	shift
	printf '\n===== %s\n$ busybox %s\n' "$label" "$*"
	status=0
	"$bb" "$@" || status=$?
	printf '[exit %s]\n' "$status"
}

printf 'busybox: %s\n' "$bb"
printf 'banner:  %s\n' "$("$bb" 2>&1 | head -1)"

printf '\n===== --list\n'
"$bb" --list | wc -l | tr -d ' ' | sed 's/^/applet count: /'
"$bb" --list | tr '\n' ' ' | sed 's/^/applets: /'
printf '\n'

probe '--caps --format json' --caps --format json

probe 'peek lines' peek f.ts --lines 2:3 --format json
probe 'peek around' peek f.ts --around 'return total' --context 1 --format json
probe 'peek truncated' peek f.ts --lines 1:4 --max-bytes 40 --format json
probe 'peek version probe' peek f.ts --lines 1:1 --max-bytes 1 --format json
probe 'peek binary' peek b.bin --format json
probe 'peek not found' peek nope.ts --format json

cp f.ts r1.ts
sha=$("$bb" peek r1.ts --lines 1:1 --max-bytes 1 --format json | sed -n 's/.*"version":"sha256:\([0-9a-f]*\)".*/\1/p')
probe 'replace dry-run with sha' replace r1.ts --old 'total + 1' --new total --sha256 "$sha" --dry-run --format json
probe 'replace single' replace r1.ts --old 'return total + 1;' --new 'return total;' --format json
probe 'replace stale' replace r1.ts --old total --new x --sha256 0000000000000000000000000000000000000000000000000000000000000000 --format json
probe 'replace ambiguous' replace r1.ts --old total --new x --format json
probe 'replace no match' replace r1.ts --old zzzz --new x --format json

cp f.ts r2.ts
printf '{"edits":[{"path":"r2.ts","old":"alpha","new":"A","expect":0},{"path":"r2.ts","old":"total + 1","new":"total"}]}' > req.json
probe 'replace batch' replace --request req.json --format json

probe 'run complete view' run --timeout 30 --max-bytes 200 --format json -- sh -c 'echo out1; echo err1 >&2'
probe 'run child exits 3' run --format json -- sh -c 'exit 3'
probe 'run spawn failure' run --format json -- /nonexistent/prog
probe 'run timeout' run --timeout 1 --format json -- sh -c 'sleep 5'
# This one is expected to be invalid JSON until defect 1 is fixed.
# shellcheck disable=SC2016 # $i must reach the child shell, not expand here
probe 'run truncated view (known broken json)' run --max-bytes 120 --format json -- sh -c 'i=0; while [ $i -lt 40 ]; do echo "line $i"; i=$((i+1)); done'

# The timeline: one interleaved line per record, and the JSON that carries the offsets.
probe 'run --timestamps (text)' run --timestamps --max-bytes 400 -- sh -c 'echo out1; sleep 0.05; echo err1 >&2; sleep 0.05; echo out2'
probe 'run --timestamps --quiet (text)' run -q -t --max-bytes 400 -- sh -c 'echo a; echo b >&2'
probe 'run --timestamps (json timeline)' run --timestamps --format json --max-bytes 200 -- sh -c 'echo x; echo y >&2'
# --brief is ignored when --timestamps is set: this shows the precedence.
# shellcheck disable=SC2016
probe 'run -t --brief (precedence)' run -t --brief both --max-bytes 300 -- sh -c 'i=0; while [ $i -lt 5 ]; do echo ok; i=$((i+1)); done'
# shellcheck disable=SC2016
probe 'run --brief both (reduction)' run --brief both --max-bytes 300 -- sh -c 'i=0; while [ $i -lt 5 ]; do echo ok; i=$((i+1)); done'
# shellcheck disable=SC2016
probe 'run --env (unbuffered child)' run -q -t --env PYTHONUNBUFFERED=1 -- sh -c 'echo "env=$PYTHONUNBUFFERED"'
probe 'brief on its own' brief -d -t 5
# A run created with -t is the only one with a timeline artifact.
tld_id=$("$bb" run -t --format json -- sh -c 'echo one; sleep 0.05; echo two >&2' | sed -n 's/.*"run":"\(R[0-9]*\)".*/\1/p')
probe 'log --stream timeline' log "$tld_id" --stream timeline
probe 'log --stream timeline (json)' log "$tld_id" --stream timeline --format json

run_id=$("$bb" run --format json -- sh -c 'echo FAILED t1; echo ok; echo diag >&2' | sed -n 's/.*"run":"\(R[0-9]*\)".*/\1/p')
probe 'log lines' log "$run_id" --lines 1:2 --format json
probe 'log match' log "$run_id" --match FAILED --context 0 --format json
probe 'log stderr' log "$run_id" --stream stderr --format json
probe 'log meta' log "$run_id" --meta --format json
probe 'log no match' log "$run_id" --match zzz --format json
probe 'log unknown run' log R999 --format json

probe 'waitfor ready' waitfor --file f.txt --timeout 1 --format json
probe 'waitfor timeout' waitfor --file nope --timeout 1 --format json
probe 'doctor' doctor --deps git,python3 --format json

printf '\n===== done\nCompare against %s/BUSYBOX-CONTRACT.md\n' "$root"
