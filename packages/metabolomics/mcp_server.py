"""零外部框架依赖的代谢组学 MCP stdio 服务，供 OpenResearch Harness 直接调用。"""

from __future__ import annotations

import json
from pathlib import Path
import sys
from typing import Any

PACKAGE_ROOT = Path(__file__).resolve().parent
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from i18n import t as _t
from orx_metabolomics import check_environment, scan_inputs, workspace_status
from tool_catalog import TOOL_REGISTRY, TOOL_SPECS, run_tool


SERVER_INFO = {"name": "orx-metabolomics", "version": "0.1.0"}
PROTOCOL_VERSION = "2024-11-05"


def _tool_definitions() -> list[dict[str, Any]]:
    defs = [
        {
            "name": "check_metabolomics_environment",
            "description": _t(
                "检测当前算力节点架构、格式转码器（ThermoRawFileParser / Wine ProteoWizard）、MS-DIAL、MetaboAnalystR 与本地谱库就绪状态。",
                "Inspect host architecture, raw-format converters (ThermoRawFileParser / Wine ProteoWizard), MS-DIAL, MetaboAnalystR, and local spectral library readiness.",
            ),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
        {
            "name": "scan_metabolomics_inputs",
            "description": _t(
                "扫描指定质谱数据目录（不读大文件正文），识别 .raw/.d/.wiff/.wiff2/.lcd、.mzML 或已有 MS-DIAL 导出表并推荐管线起点。",
                "Scan an MS data directory (without reading large file bodies) to detect .raw/.d/.wiff/.wiff2/.lcd, .mzML, or existing MS-DIAL exports and recommend the pipeline entry stage.",
            ),
            "inputSchema": {
                "type": "object",
                "properties": {"path": {"type": "string", "description": _t("待扫描的本地或挂载数据目录路径", "Local or mounted data directory path to scan")}},
                "required": ["path"],
                "additionalProperties": False,
            },
        },
        {
            "name": "get_metabolomics_workspace_status",
            "description": _t(
                "读取当前项目 outputs/ 下的 8 阶段状态、待科研审核表格列表和最近产物。",
                "Read the 8-stage pipeline status, pending scientific review tables, and recent artifacts under outputs/ for this project.",
            ),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        },
    ]
    for spec in TOOL_SPECS:
        defs.append(
            {
                "name": spec.name,
                "description": spec.description,
                "inputSchema": spec.schema.model_json_schema(),
            }
        )
    return defs


def handle_rpc(request: dict[str, Any]) -> dict[str, Any] | None:
    method = request.get("method")
    req_id = request.get("id")
    params = request.get("params") or {}

    if method == "notifications/initialized" or req_id is None:
        return None

    def ok(result: Any) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    def err(code: int, message: str) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}

    if method == "initialize":
        return ok(
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            }
        )
    if method == "ping":
        return ok({})
    if method == "tools/list":
        return ok({"tools": _tool_definitions()})
    if method == "tools/call":
        tool_name = params.get("name", "")
        arguments = params.get("arguments") or {}
        try:
            if tool_name == "check_metabolomics_environment":
                result: Any = check_environment()
            elif tool_name == "scan_metabolomics_inputs":
                result = scan_inputs(str(arguments["path"]))
            elif tool_name == "get_metabolomics_workspace_status":
                result = workspace_status()
            elif tool_name in TOOL_REGISTRY:
                result = run_tool(tool_name, arguments)
            else:
                return err(-32601, f"未知工具：{tool_name}")
            is_error = isinstance(result, dict) and result.get("success") is False and result.get("status") == "failed"
            return ok(
                {
                    "content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False, indent=2)}],
                    "isError": is_error,
                }
            )
        except Exception as exc:
            return ok(
                {
                    "content": [{"type": "text", "text": json.dumps({"success": False, "error": str(exc)}, ensure_ascii=False)}],
                    "isError": True,
                }
            )
    return err(-32601, f"不支持的 MCP 方法：{method}")


def main() -> int:
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            request = json.loads(text)
        except json.JSONDecodeError:
            continue
        response = handle_rpc(request)
        if response is not None:
            sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
