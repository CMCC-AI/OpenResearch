#!/bin/sh
# Offline verification under the actual executor UID, also usable after deployment.
set -eu
test "$(id -u)" = 1000
for tool in python python3 pip pip3 uv uvx git ssh curl wget rg jq sqlite3 zip unzip file ps cc make pkg-config pdftotext; do
  command -v "$tool" >/dev/null
done
python3 -m pip --version
uv --version
python3 -c 'import numpy, pandas, scipy, matplotlib, openpyxl, requests, bs4, lxml, PIL, docx, shapefile, shapely, PyPDF2'
python3 /usr/local/libexec/orx/check-pdf.py
mkdir -p /home/node/.npm
if [ -n "$(find /home/node/.npm ! -uid 1000 -print -quit)" ]; then
  echo '/home/node/.npm contains entries not owned by uid 1000' >&2
  exit 1
fi
scratch=$(mktemp -d /tmp/opencode/runtime-check.XXXXXX)
npm_scratch=$(mktemp -d /home/node/.npm/runtime-check.XXXXXX)
trap 'rm -rf "$scratch" "$npm_scratch"' EXIT HUP INT TERM
printf 'npm cache write check\n' > "$npm_scratch/check"
test ! -d /home/node/.npm/_cacache/tmp || test -w /home/node/.npm/_cacache/tmp
printf 'print("executor write check passed")\n' > "$scratch/check.py"
python3 "$scratch/check.py"
python3 -m venv "$scratch/venv"
"$scratch/venv/bin/python" -m pip --version
uv --offline --no-python-downloads venv --python /usr/bin/python3 "$scratch/uv-venv"
"$scratch/uv-venv/bin/python" -c 'import sys; assert sys.prefix != sys.base_prefix'
echo 'Executor tools and non-root temporary writes verified offline'
