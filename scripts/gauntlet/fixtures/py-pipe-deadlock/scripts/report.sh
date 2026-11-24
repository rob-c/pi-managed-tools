#!/bin/sh
# Nightly orders report. Usage: scripts/report.sh DATA_DIR
set -eu
data="${1:-data/full}"
mkdir -p out
exec "${PYTHON:-python3}" -m app.report "$data" --out out/report.txt
