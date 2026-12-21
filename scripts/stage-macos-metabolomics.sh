#!/bin/bash
# Stages packages/metabolomics and a relocatable macOS Python 3.11 runtime
# (Astral python-build-standalone via `uv`) for bundling into dist/MobileSci.app.
#
# Usage: scripts/stage-macos-metabolomics.sh [--python-version 3.11] [--out-dir macos-metabolomics-staging]
set -euo pipefail

PYTHON_VERSION="3.11"
OUT_DIR="macos-metabolomics-staging"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --python-version) PYTHON_VERSION="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ "$OUT_DIR" == /* ]]; then
  STAGE_ROOT="$OUT_DIR"
else
  STAGE_ROOT="$ROOT/$OUT_DIR"
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "stage-macos-metabolomics.sh: uv is required (install via brew install uv)" >&2
  exit 1
fi

METABOLOMICS_SRC="$ROOT/packages/metabolomics"
METABOLOMICS_DST="$STAGE_ROOT/metabolomics"
PYTHON_DST="$STAGE_ROOT/python"

rm -rf "$STAGE_ROOT"
mkdir -p "$METABOLOMICS_DST" "$PYTHON_DST"

# 1. Copy packages/metabolomics excluding caches, virtualenvs, outputs, and large *.msp files.
echo "==> Staging packages/metabolomics"
tar -C "$METABOLOMICS_SRC" \
  --exclude='.venv' \
  --exclude='__pycache__' \
  --exclude='.pytest_cache' \
  --exclude='outputs' \
  --exclude='*.pyc' \
  --exclude='database/msdial_lib/*.msp' \
  -cf - . | tar -C "$METABOLOMICS_DST" -xf -

# 2. Install relocatable standalone macOS Python via uv into a temp dir, then copy cleanly.
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "==> Staging standalone relocatable Python $PYTHON_VERSION via uv"
UV_PYTHON_INSTALL_DIR="$TMP/py-installs" uv python install "$PYTHON_VERSION"
PY_BIN="$(UV_PYTHON_INSTALL_DIR="$TMP/py-installs" uv python find --managed-python --no-project "$PYTHON_VERSION")"
PY_ROOT="$(cd "$(dirname "$PY_BIN")/.." && pwd)"
cp -a "$PY_ROOT/." "$PYTHON_DST/"

# 3. Install core dependencies from packages/metabolomics/pyproject.toml.
echo "==> Installing metabolomics Python dependencies"
uv pip install --python "$PYTHON_DST/bin/python3" \
  --break-system-packages \
  "lz4>=4.3.0" \
  "matplotlib>=3.9,<4" \
  "msgpack>=1.0.8" \
  "numpy>=2.0.0" \
  "openpyxl>=3.1.5" \
  "pandas>=2.2.0" \
  "psutil>=7.2,<8" \
  "pydantic>=2.8,<3" \
  "python-dotenv>=1.0.1" \
  "requests>=2.32.3" \
  "scipy>=1.14.0" \
  "statsmodels>=0.14.4"

# 4. Relocation smoke test in a fresh temporary path.
echo "==> Running relocation smoke test"
RELOC="$TMP/reloc-test"
mkdir -p "$RELOC/python" "$RELOC/metabolomics"
cp -a "$PYTHON_DST/." "$RELOC/python/"
cp -a "$METABOLOMICS_DST/." "$RELOC/metabolomics/"
"$RELOC/python/bin/python3" "$RELOC/metabolomics/orx_metabolomics.py" list-tools >/dev/null
ENV_JSON="$("$RELOC/python/bin/python3" "$RELOC/metabolomics/orx_metabolomics.py" check-env)"
echo "$ENV_JSON" | "$RELOC/python/bin/python3" -c 'import json,sys; d=json.load(sys.stdin); assert d["python"]["scientificDeps"], f"Missing scientific deps: {d}"; print("Relocation OK:", d["python"]["version"], "pythonOraReady=", d["pathway"].get("pythonOraReady"))'

echo "==> Staged metabolomics engine and relocatable Python under $STAGE_ROOT"
