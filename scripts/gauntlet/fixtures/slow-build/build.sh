#!/bin/sh
# Build dist/app. Usage: ./build.sh
set -eu
cd "$(dirname "$0")"
exec "${PYTHON:-python3}" -m buildsys.driver
