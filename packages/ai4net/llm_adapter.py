"""Resolve OpenAI-compatible LLM credentials from MobileSci gateway env or opencode.jsonc."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
from typing import Any

KNOWN_PROVIDER_BASE_URLS: dict[str, str] = {
    "moonshotai-cn": "https://api.moonshot.cn/v1",
    "moonshotai": "https://api.moonshot.ai/v1",
    "deepseek": "https://api.deepseek.com/v1",
    "openai": "https://api.openai.com/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "siliconflow": "https://api.siliconflow.cn/v1",
    "dashscope": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "zhipuai": "https://open.bigmodel.cn/api/paas/v4",
}


def _strip_jsonc(raw: str) -> str:
    # Remove /* ... */ and // comments outside strings
    out: list[str] = []
    i = 0
    n = len(raw)
    in_str = False
    esc = False
    while i < n:
        ch = raw[i]
        if in_str:
            out.append(ch)
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
        elif ch == "/" and i + 1 < n and raw[i + 1] == "/":
            i += 2
            while i < n and raw[i] != "\n":
                i += 1
        elif ch == "/" and i + 1 < n and raw[i + 1] == "*":
            i += 2
            while i + 1 < n and not (raw[i] == "*" and raw[i + 1] == "/"):
                i += 1
            i += 2
        else:
            out.append(ch)
            i += 1
    cleaned = "".join(out)
    # Remove trailing commas before } or ]
    return re.sub(r",\s*([}\]])", r"\1", cleaned)


def _read_opencode_config() -> dict[str, Any] | None:
    candidates: list[Path] = []
    xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
    if xdg:
        candidates.append(Path(xdg) / "opencode/opencode.jsonc")
        candidates.append(Path(xdg) / "opencode/opencode.json")
    home = Path.home()
    candidates.extend([
        home / ".config/opencode/opencode.jsonc",
        home / ".config/opencode/opencode.json",
        Path("/run/orx-config/opencode/opencode.jsonc"),
    ])
    for path in candidates:
        if path.is_file():
            try:
                return json.loads(_strip_jsonc(path.read_text(encoding="utf-8")))
            except Exception:
                continue
    return None


def resolve_llm_config(
    base_url: str | None = None,
    model: str | None = None,
    api_key: str | None = None,
) -> dict[str, Any]:
    """Return {configured, source, base_url, model, api_key} without exposing key in summaries."""
    bu = (base_url or os.environ.get("ORX_AI4NET_BASE_URL") or "").strip()
    ak = (api_key or os.environ.get("ORX_AI4NET_API_KEY") or os.environ.get("LLM_API_KEY") or "").strip()
    md = (model or os.environ.get("ORX_AI4NET_MODEL") or "").strip()

    if bu and ak and md:
        return {"configured": True, "source": "env_or_gateway", "base_url": bu.rstrip("/"), "model": md, "api_key": ak}

    cfg = _read_opencode_config()
    if isinstance(cfg, dict):
        providers = cfg.get("provider") or {}
        pref = str(cfg.get("model") or "").strip()
        prov_id, pref_model = (pref.split("/", 1) if "/" in pref else ("", pref))
        ordered: list[tuple[str, dict[str, Any], str]] = []
        if prov_id and isinstance(providers.get(prov_id), dict):
            ordered.append((prov_id, providers[prov_id], pref_model))
        for pid, pentry in providers.items():
            if pid != prov_id and isinstance(pentry, dict):
                models_dict = pentry.get("models") or {}
                first_m = next(iter(models_dict.keys()), "") if isinstance(models_dict, dict) else ""
                ordered.append((pid, pentry, first_m))
        for pid, pentry, cand_model in ordered:
            opts = pentry.get("options") or {}
            cand_key = ak or str(opts.get("apiKey") or "").strip()
            cand_base = bu or str(opts.get("baseURL") or KNOWN_PROVIDER_BASE_URLS.get(pid, "")).strip()
            final_model = md or cand_model
            if cand_base and cand_key and final_model:
                return {
                    "configured": True,
                    "source": f"opencode:{pid}",
                    "base_url": cand_base.rstrip("/"),
                    "model": final_model,
                    "api_key": cand_key,
                }

    return {
        "configured": False,
        "source": "none",
        "base_url": bu or None,
        "model": md or None,
        "api_key": None,
    }


def llm_status_public() -> dict[str, Any]:
    cfg = resolve_llm_config()
    return {
        "configured": bool(cfg["configured"]),
        "source": cfg["source"],
        "baseUrl": cfg["base_url"],
        "model": cfg["model"],
    }


def inject_env_for_provider(cfg: dict[str, Any], key_env: str = "AI4NET_RUNTIME_LLM_KEY") -> str:
    if not cfg.get("configured") or not cfg.get("api_key"):
        raise RuntimeError("未检测到可用 LLM 配置（请在 MobileSci 系统设置或 opencode.jsonc 配置模型供应商）。")
    os.environ[key_env] = str(cfg["api_key"])
    return key_env
