#!/usr/bin/env bash
set -euo pipefail

SIMAI_DIR="${AI4NET_SIMAI_DIR:-/opt/SimAI}"
BIN_DIR="${AI4NET_BIN_DIR:-/opt/ai4net-bin}"
HOST="${AI4NET_SIM_HOST:-127.0.0.1}"
PORT="${AI4NET_SIM_PORT:-7020}"

mkdir -p "$BIN_DIR" /tmp/ai4net-sim

if [ -d "$SIMAI_DIR/astra-sim-alibabacloud" ]; then
  # Mirror original SimAI build prefix so absolute header symlinks inside build/include/ns3 resolve cleanly
  SAMPLE_HDR="$SIMAI_DIR/astra-sim-alibabacloud/extern/network_backend/ns3-interface/simulation/build/include/ns3/bulk-send-helper.h"
  if [ -L "$SAMPLE_HDR" ]; then
    LINK_TARGET="$(readlink "$SAMPLE_HDR" || true)"
    ORIG_PREFIX="${LINK_TARGET%%/astra-sim-alibabacloud/*}"
    if [ -n "$ORIG_PREFIX" ] && [ "$ORIG_PREFIX" != "$SIMAI_DIR" ] && [ ! -e "$ORIG_PREFIX" ]; then
      mkdir -p "$(dirname "$ORIG_PREFIX")"
      ln -sfn "$SIMAI_DIR" "$ORIG_PREFIX"
    fi
  fi
  if [ ! -x "$BIN_DIR/simai-replay" ] || [ ! -x "$BIN_DIR/simai-replay-dag" ] || [ ! -x "$BIN_DIR/simai-replay-flow" ]; then
    echo "[ai4net-sim] Compiling native SimAI replay binaries against $SIMAI_DIR ..."
    python3 /opt/ai4net-sim/scripts/build_all_native.py --simai "$SIMAI_DIR" --out-dir "$BIN_DIR"
  fi
  export LD_LIBRARY_PATH="$SIMAI_DIR/astra-sim-alibabacloud/extern/network_backend/ns3-interface/simulation/build/lib:${LD_LIBRARY_PATH:-}"
else
  echo "[ai4net-sim] WARNING: $SIMAI_DIR not found; native ns-3 replay disabled until mounted."
fi

exec uvicorn sim_service:app --host "$HOST" --port "$PORT" --log-level info
