#!/usr/bin/env bash
# 按需拉起一次 Wine ProteoWizard 容器批量转换非 Thermo 厂商数据（.d / .wiff / .wiff2 / .lcd / Waters .raw），
# 转换完成立即销毁容器释放内存，避免常驻内存与非 root /wineprefix64 权限问题。
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "用法: $0 <raw_input_dir> <mzml_output_dir> [centroid:vendor|cwt|none]" >&2
  exit 2
fi

INPUT_DIR="$(cd "$1" && pwd)"
mkdir -p "$2"
OUTPUT_DIR="$(cd "$2" && pwd)"
CENTROID="${3:-vendor}"
IMAGE="${PWIZ_DOCKER_IMAGE:-proteowizard/pwiz-skyline-i-agree-to-the-vendor-licenses:latest}"
MEMORY="${PWIZ_MEMORY_LIMIT:-12g}"
TIMEOUT_SECS="${PWIZ_TIMEOUT_SECONDS:-3600}"

# 为非 root 运行准备独立可写的 /tmp/.wineprefix，防止容器内置只读 wineprefix 权限报错。
WINEPREFIX_HOST="$(mktemp -d)"
cleanup() {
  rm -rf "$WINEPREFIX_HOST"
}
trap cleanup EXIT

mapfile -t INPUT_NAMES < <(
  python3 - "$INPUT_DIR" <<'PY'
import sys
from pathlib import Path

root = Path(sys.argv[1])
for entry in sorted(root.iterdir(), key=lambda p: p.name.lower()):
    suffix = entry.suffix.lower()
    if (entry.is_dir() and suffix in {".d", ".raw"}) or (entry.is_file() and suffix in {".raw", ".wiff", ".wiff2", ".lcd"}):
        print(f"/data/{entry.name}")
PY
)

if [ "${#INPUT_NAMES[@]}" -eq 0 ]; then
  echo "未在 $INPUT_DIR 中发现受支持的厂商原始样本。" >&2
  exit 1
fi

FILTER_ARGS=()
if [ "$CENTROID" != "none" ]; then
  FILTER_ARGS=(--filter "peakPicking ${CENTROID} msLevel=1-")
fi

timeout "${TIMEOUT_SECS}" docker run \
  --rm \
  --platform=linux/amd64 \
  --memory="${MEMORY}" \
  --network=none \
  -u "$(id -u):$(id -g)" \
  -e WINEDEBUG=-all \
  -e WINEPREFIX=/wineprefix-rw \
  -v "${WINEPREFIX_HOST}:/wineprefix-rw:rw" \
  -v "${INPUT_DIR}:/data:ro" \
  -v "${OUTPUT_DIR}:/out:rw" \
  "${IMAGE}" \
  wine msconvert "${INPUT_NAMES[@]}" --mzML --mz64 --inten32 --zlib "${FILTER_ARGS[@]}" --outdir /out
