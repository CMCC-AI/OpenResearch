"""OpenResearch 代谢组学领域引擎 CLI（JSON 协议，用于 Rust 网关、orx 子命令与计算容器）。"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import time
from typing import Any

import pandas as pd

PACKAGE_ROOT = Path(__file__).resolve().parent
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

import reviews
from i18n import t as _t
from storage_paths import (
    get_database_root,
    get_output_root,
    get_project_root,
    input_roots,
    portable_path,
    resolve_database_path,
    resolve_input_path,
    resolve_output_path,
)
from tool_catalog import TOOL_REGISTRY, TOOL_SPECS, run_tool
from tools.msconvert_tool import (
    ALL_SUPPORTED_RAW_SUFFIXES,
    SUPPORTED_RAW_DIR_SUFFIXES,
    SUPPORTED_RAW_FILE_SUFFIXES,
    is_supported_raw_input,
    resolve_pwiz_docker_image,
    resolve_thermorawfileparser_path,
)
from tools.msdial_method import DEFAULT_METHOD_FILES, DEFAULT_MSP_FILES
from tools.msdial_runner import resolve_msdial_path

REQUIRED_MSP_FILES = (
    "MSMS-Public_experimentspectra-pos-VS19.msp",
    "MSMS-Public_experimentspectra-neg-VS19.msp",
    "MSMS-Pos-GNPS.msp",
    "MSMS-Neg-GNPS.msp",
)


def _is_en() -> bool:
    return os.environ.get("ORX_LOCALE", "").strip().lower().startswith("en")


def _t(zh: str, en: str) -> str:
    return en if _is_en() else zh


def _probe_r_pathway_runtime(rscript: str | None) -> tuple[bool, str | None, str | None, str | None]:
    if not rscript:
        return False, None, None, None
    script = (
        "cat(R.Version()$major, '.', R.Version()$minor, '|', "
        "requireNamespace('MetaboAnalystR', quietly=TRUE), '|', "
        "requireNamespace('jsonlite', quietly=TRUE), '|', "
        "if (requireNamespace('MetaboAnalystR', quietly=TRUE)) "
        "as.character(utils::packageVersion('MetaboAnalystR')) else '', sep='')"
    )
    try:
        probe = subprocess.run(
            [rscript, "--vanilla", "-e", script],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        if probe.returncode != 0:
            return False, None, None, None
        parts = probe.stdout.strip().splitlines()[-1].split("|")
        if len(parts) < 4:
            return False, None, None, None
        r_ver = parts[0].strip() or None
        has_ma = parts[1].strip().upper() == "TRUE"
        has_json = parts[2].strip().upper() == "TRUE"
        ma_ver = parts[3].strip() or None
        warn = None
        if has_ma and ma_ver and not ma_ver.startswith("4."):
            warn = _t(
                f"检测到 MetaboAnalystR {ma_ver}，当前脚本已针对 4.x（如 4.3.0）验证，主版本差异需关注接口兼容性",
                f"Detected MetaboAnalystR {ma_ver}; current scripts are validated against 4.x (e.g. 4.3.0), please watch for API differences.",
            )
        return has_ma and has_json, r_ver, ma_ver, warn
    except Exception:
        return False, None, None, None


def _unsupported_hint(suffix: str) -> str | None:
    if suffix == ".unifi":
        return _t(
            "Waters UNIFI 专有格式暂不支持容器内直转，请先在 UNIFI 工作站导出 .mzML 后直接导入。",
            "Waters UNIFI proprietary format cannot be converted directly in container; export .mzML from the UNIFI workstation first.",
        )
    if suffix == ".uep":
        return _t(
            "Waters UNIFI 专有格式暂不支持容器内直转，请先在仪器工作站导出 .mzML 后直接导入。",
            "Waters UNIFI proprietary format cannot be converted directly in container; export .mzML from the instrument workstation first.",
        )
    return None


UNSUPPORTED_HINTS = {
    ".unifi": "Waters UNIFI 专有格式暂不支持容器内直转，请先在 UNIFI 工作站导出 .mzML 后直接导入。",
    ".uep": "Waters UNIFI 专有格式暂不支持容器内直转，请先在仪器工作站导出 .mzML 后直接导入。",
}


def check_environment() -> dict[str, Any]:
    arch = platform.machine().lower()
    is_x86_64 = arch in {"x86_64", "amd64"}
    rscript = os.environ.get("RSCRIPT_PATH") or shutil.which("Rscript")
    metaboanalyst_r_ok, r_version, ma_version, ma_warning = _probe_r_pathway_runtime(rscript)

    thermo_path = None
    try:
        thermo_path = resolve_thermorawfileparser_path()
    except FileNotFoundError:
        thermo_path = None

    msdial_path: str | None = None
    try:
        msdial_path = str(resolve_msdial_path())
    except (FileNotFoundError, ValueError):
        msdial_path = None

    raw_msconvert = os.environ.get("MSCONVERT_PATH")
    if raw_msconvert and Path(raw_msconvert).is_dir():
        for exe_name in ("msconvert.exe", "msconvert"):
            cand = Path(raw_msconvert) / exe_name
            if cand.is_file():
                raw_msconvert = str(cand)
                break
    msconvert_path = raw_msconvert or shutil.which("msconvert")
    pwiz_image = resolve_pwiz_docker_image()

    db_root = get_database_root()
    methods = {
        polarity: resolve_database_path(rel).is_file()
        for polarity, rel in DEFAULT_METHOD_FILES.items()
    }
    msp_libs = {
        polarity: resolve_database_path(rel).is_file()
        for polarity, rel in DEFAULT_MSP_FILES.items()
    }
    msp_files = {
        name: resolve_database_path(f"msdial_lib/{name}").is_file()
        for name in REQUIRED_MSP_FILES
    }
    hsa_pathway_dir = resolve_database_path("pathway/metaboanalyst/hsa/current")
    kegg_rest_root = resolve_database_path("pathway/kegg_rest")
    ma_root = resolve_database_path("pathway/metaboanalyst")
    available_organisms: set[str] = set()
    for scan_root, marker in ((ma_root, "manifest.json"), (kegg_rest_root, "pathway_membership.csv")):
        if scan_root.is_dir():
            for org_dir in scan_root.iterdir():
                if org_dir.is_dir() and (org_dir / "current" / marker).is_file():
                    available_organisms.add(org_dir.name)
    python_ora_ready = (kegg_rest_root / "hsa" / "current" / "pathway_membership.csv").is_file() or bool(available_organisms)
    llm_key = (os.environ.get("ORX_METABOLOMICS_API_KEY") or os.environ.get("OPENAI_API_KEY") or "").strip()
    llm_base = (os.environ.get("ORX_METABOLOMICS_BASE_URL") or os.environ.get("OPENAI_BASE_URL") or "").strip()
    llm_model = (os.environ.get("ORX_METABOLOMICS_MODEL") or os.environ.get("MODEL_NAME") or "").strip()
    llm_source = (
        "orx_metabolomics_env" if os.environ.get("ORX_METABOLOMICS_API_KEY")
        else "openai_env" if os.environ.get("OPENAI_API_KEY")
        else "unconfigured"
    )

    return {
        "architecture": platform.machine(),
        "isX86_64": is_x86_64,
        "platform": platform.system(),
        "python": {
            "version": platform.python_version(),
            "executable": sys.executable,
            "scientificDeps": all(
                importlib.util.find_spec(pkg) is not None
                for pkg in (
                    "pandas",
                    "numpy",
                    "scipy",
                    "statsmodels",
                    "matplotlib",
                    "pydantic",
                    "requests",
                    "lz4",
                    "msgpack",
                )
            ),
        },
        "converters": {
            "thermoNativeReady": thermo_path is not None,
            "thermoPath": str(thermo_path) if thermo_path else None,
            "msconvertLocalReady": bool(msconvert_path and Path(msconvert_path).is_file()),
            "pwizWineContainerImage": pwiz_image,
            "supportedRawExtensions": sorted(ALL_SUPPORTED_RAW_SUFFIXES),
        },
        "msdial": {
            "ready": bool(msdial_path and Path(msdial_path).is_file()),
            "path": msdial_path,
            "methodsReady": all(methods.values()),
            "mspLibrariesReady": all(msp_files.values()),
            "mspDetails": msp_libs,
            "mspFiles": msp_files,
        },
        "pathway": {
            "rscriptReady": bool(rscript),
            "rscriptPath": rscript,
            "rVersion": r_version,
            "metaboAnalystRReady": metaboanalyst_r_ok,
            "metaboAnalystRVersion": ma_version,
            "metaboAnalystRVersionWarning": ma_warning,
            "hsaLibraryReady": hsa_pathway_dir.is_dir(),
            "pythonOraReady": python_ora_ready,
            "availableOrganisms": sorted(available_organisms),
        },
        "llm": {
            "configured": bool(llm_key and llm_base and llm_model),
            "model": llm_model or None,
            "source": llm_source,
        },
        "paths": {
            "projectRoot": str(get_project_root()),
            "outputRoot": str(get_output_root()),
            "databaseRoot": str(db_root),
            "inputRoots": [str(p) for p in input_roots()],
        },
    }


def _dir_size_bytes(directory: Path) -> int:
    total = 0
    try:
        for root, _, files in os.walk(directory):
            for name in files:
                try:
                    total += (Path(root) / name).stat().st_size
                except OSError:
                    pass
    except OSError:
        pass
    return total


def scan_inputs(target_dir: str | Path, max_depth: int = 3) -> dict[str, Any]:
    """扫描挂载数据目录（含 POS/NEG/Batch 子目录），识别 raw/mzML/MS-DIAL 矩阵与容量估算。"""
    source = Path(os.path.expandvars(str(target_dir))).expanduser().resolve()
    if not source.is_dir():
        raise NotADirectoryError(_t(f"数据目录不存在：{source}", f"Data directory not found: {source}"))

    raw_items: list[dict[str, Any]] = []
    mzml_items: list[dict[str, Any]] = []
    msdial_artifacts: list[dict[str, Any]] = []
    unsupported_items: list[dict[str, Any]] = []
    subdirs: list[str] = []
    total_bytes = 0
    is_windows = platform.system() == "Windows"

    queue: list[tuple[Path, int]] = [(source, 0)]
    scanned_entries = 0
    max_entries = 5000

    while queue and scanned_entries < max_entries:
        cur_dir, depth = queue.pop(0)
        try:
            entries = sorted(cur_dir.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            continue
        for entry in entries:
            if scanned_entries >= max_entries:
                break
            scanned_entries += 1
            if entry.name.startswith("."):
                continue
            suffix = entry.suffix.lower()
            rel_name = str(entry.relative_to(source)) if cur_dir != source else entry.name
            if is_supported_raw_input(entry):
                kind = "thermo_raw_file" if (entry.is_file() and suffix == ".raw") else "vendor_raw"
                size_bytes = _dir_size_bytes(entry) if entry.is_dir() else entry.stat().st_size
                total_bytes += size_bytes
                raw_items.append(
                    {
                        "name": rel_name,
                        "path": str(entry),
                        "extension": suffix,
                        "isDirectory": entry.is_dir(),
                        "kind": kind,
                        "sizeBytes": size_bytes,
                    }
                )
            elif entry.is_file() and suffix == ".mzml":
                size_bytes = entry.stat().st_size
                total_bytes += size_bytes
                mzml_items.append(
                    {
                        "name": rel_name,
                        "path": str(entry),
                        "sizeBytes": size_bytes,
                    }
                )
            elif entry.name in {
                "peak_area_zero.csv",
                "peak_area_baseline.csv",
                "peak_intensity_matrix.csv",
                "peak_annotation_table.csv",
                "processing_manifest.json",
                "feature_table.csv",
            }:
                size_bytes = entry.stat().st_size
                total_bytes += size_bytes
                msdial_artifacts.append(
                    {
                        "name": rel_name,
                        "path": str(entry),
                        "sizeBytes": size_bytes,
                    }
                )
            elif entry.is_dir() and (entry / "processing_manifest.json").is_file():
                msdial_artifacts.append({"name": rel_name, "path": str(entry), "isDirectory": True})
            elif suffix in UNSUPPORTED_HINTS:
                unsupported_items.append({"name": rel_name, "reason": _unsupported_hint(suffix) or UNSUPPORTED_HINTS[suffix]})
            elif entry.is_dir() and depth < max_depth:
                subdirs.append(rel_name)
                queue.append((entry, depth + 1))

    # 决定推荐分析起点
    has_msdial_areas = any(
        Path(item["name"]).name in {"peak_area_zero.csv", "peak_area_baseline.csv", "processing_manifest.json"}
        or item.get("isDirectory")
        for item in msdial_artifacts
    )
    if has_msdial_areas:
        recommended_start = "qc_preprocessing"
        recommended_label = _t(
            "检测到 MS-DIAL 导出面积矩阵，可跳过转码与峰处理直接从“样本分组与 M05 质控”起步",
            "Detected MS-DIAL peak-area matrices; skip conversion/peak picking and start at Sample Metadata & M05 QC.",
        )
    elif mzml_items:
        recommended_start = "msdial_annotation"
        recommended_label = _t(
            "检测到 .mzML 质谱文件，可直接从“MS-DIAL 峰处理与注释”起步",
            "Detected .mzML files; start directly at MS-DIAL Peak Picking & Annotation.",
        )
    elif raw_items:
        has_vendor_wine = any(item["kind"] != "thermo_raw_file" for item in raw_items)
        recommended_start = "raw_conversion"
        if is_windows:
            recommended_label = _t(
                "检测到质谱原始数据，将通过本机 Windows ProteoWizard msconvert 原生转码为 .mzML",
                "Detected raw MS data; will convert to .mzML via native Windows ProteoWizard msconvert.",
            )
        elif has_vendor_wine:
            recommended_label = _t(
                "检测到非 Thermo 多厂商原始数据，将通过按批 Wine 容器转码为 .mzML",
                "Detected non-Thermo vendor raw data; will convert to .mzML in batch Wine containers.",
            )
        else:
            recommended_label = _t(
                "检测到 Thermo .raw 文件，将优先使用原生 Linux ThermoRawFileParser 快速转码",
                "Detected Thermo .raw files; will prefer native Linux ThermoRawFileParser for fast conversion.",
            )
    else:
        recommended_start = "unknown"
        recommended_label = _t(
            "当前目录未识别到受支持的 .raw/.d/.wiff/.wiff2/.lcd、.mzML 或 MS-DIAL 导出结果",
            "No supported .raw/.d/.wiff/.wiff2/.lcd, .mzML, or MS-DIAL exports detected in this directory.",
        )

    return {
        "directory": str(source),
        "recommendedStart": recommended_start,
        "recommendedLabel": recommended_label,
        "totalBytes": total_bytes,
        "subdirs": subdirs[:100],
        "counts": {
            "raw": len(raw_items),
            "mzml": len(mzml_items),
            "msdialArtifacts": len(msdial_artifacts),
            "unsupported": len(unsupported_items),
        },
        "rawItems": raw_items[:200],
        "mzmlItems": mzml_items[:200],
        "msdialArtifacts": msdial_artifacts[:50],
        "unsupportedItems": unsupported_items[:50],
    }


def _stage_entry(
    stage_id: str,
    title: str,
    directory: Path,
    *,
    requires_review: bool = False,
    reviewed: bool = False,
    ready_hint: str = "",
) -> dict[str, Any]:
    exists = directory.is_dir() and any(directory.iterdir())
    if requires_review and exists:
        status = "completed" if reviewed else "needs_review"
    elif exists:
        status = "completed"
    else:
        status = "pending"
    return {
        "id": stage_id,
        "title": title,
        "status": status,
        "requiresReview": requires_review,
        "reviewed": reviewed,
        "outputDir": portable_path(directory) if exists else None,
        "hint": ready_hint,
    }


def _has_dual_track_area_matrices(run_dir: Path) -> bool:
    """要求峰高之外的双口径峰面积矩阵均存在且非空，才可认定 MS-DIAL 批次完成。"""
    modern_zero = run_dir / "peak_area_matrix.csv"
    modern_base = run_dir / "peak_area_above_baseline_matrix.csv"
    if (
        modern_zero.is_file()
        and modern_zero.stat().st_size > 0
        and modern_base.is_file()
        and modern_base.stat().st_size > 0
    ):
        return True
    legacy_zero = run_dir / "peak_area_zero.csv"
    legacy_base = run_dir / "peak_area_baseline.csv"
    return (
        legacy_zero.is_file()
        and legacy_zero.stat().st_size > 0
        and legacy_base.is_file()
        and legacy_base.stat().st_size > 0
    )


def _pid_check_available() -> bool:
    try:
        import psutil  # type: ignore  # noqa: F401

        return True
    except Exception:
        return os.name != "nt"


def _pid_is_alive(pid: Any) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        import psutil  # type: ignore

        return bool(psutil.pid_exists(pid))
    except Exception:
        pass
    if os.name == "nt":
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _inspect_msdial_stage(msdial_root: Path) -> dict[str, Any]:
    msdial_title = _t("2. 峰处理与注释", "2. Peak Picking & Annotation")
    msdial_hint = _t("按正/负离子模式分别执行 MS-DIAL", "Run MS-DIAL separately for positive and negative modes")
    if not msdial_root.is_dir():
        return {
            "id": "msdial",
            "title": msdial_title,
            "status": "pending",
            "detail": None,
            "stale": False,
            "runs": [],
            "requiresReview": False,
            "reviewed": False,
            "outputDir": None,
            "hint": msdial_hint,
        }
    manifests = sorted(
        msdial_root.rglob("processing_manifest.json"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    if not manifests:
        return {
            "id": "msdial",
            "title": msdial_title,
            "status": "pending",
            "detail": None,
            "stale": False,
            "runs": [],
            "requiresReview": False,
            "reviewed": False,
            "outputDir": None,
            "hint": msdial_hint,
        }

    runs: list[dict[str, Any]] = []
    now_ts = time.time()
    for manifest in manifests:
        run_dir = manifest.parent
        run_id = run_dir.name
        try:
            data = json.loads(manifest.read_text(encoding="utf-8"))
        except Exception:
            runs.append(
                {
                    "runId": run_id,
                    "polarity": None,
                    "status": "failed",
                    "phase": "failed",
                    "message": _t("processing_manifest.json 解析失败", "Failed to parse processing_manifest.json"),
                    "stale": False,
                }
            )
            continue

        raw_status = str(data.get("status") or "").strip().lower()
        tp = data.get("tool_progress") if isinstance(data.get("tool_progress"), dict) else {}
        phase = str(tp.get("phase") or data.get("phase") or raw_status or "unknown")
        stage_label = str(tp.get("stage") or "").strip()
        msg = str(tp.get("message") or data.get("message") or "").strip()
        polarity = data.get("polarity")
        pid = data.get("pid")
        runner_pid = data.get("runner_pid")
        try:
            mtime_age = max(0.0, now_ts - manifest.stat().st_mtime)
        except OSError:
            mtime_age = 9999.0

        stale = False
        if raw_status == "success":
            if _has_dual_track_area_matrices(run_dir):
                eff_status = "completed"
            else:
                eff_status = "failed"
                msg = msg or _t(
                    "processing_manifest 标记成功但缺少双口径峰面积矩阵文件",
                    "processing_manifest reports success but dual peak-area matrices are missing",
                )
        elif raw_status == "running":
            if isinstance(runner_pid, int) and runner_pid > 0 and _pid_check_available():
                if _pid_is_alive(runner_pid):
                    eff_status = "running"
                else:
                    eff_status = "interrupted"
                    stale = True
                    msg = msg or _t("MS-DIAL 运行进程已意外退出", "MS-DIAL process exited unexpectedly")
            elif mtime_age <= 300.0 or _pid_is_alive(pid):
                eff_status = "running"
            else:
                eff_status = "interrupted"
                stale = True
                msg = msg or _t(
                    "运行记录长时间未更新且子进程已退出",
                    "Run record has not updated and the child process exited",
                )
        else:
            eff_status = "failed"

        display_msg = msg or stage_label or phase
        if stage_label and msg and stage_label not in msg and msg != stage_label:
            display_msg = f"{stage_label}：{msg}"
        runs.append(
            {
                "runId": str(data.get("run_id") or run_id),
                "polarity": polarity,
                "status": eff_status,
                "phase": phase,
                "message": display_msg,
                "stale": stale,
            }
        )

    running_runs = [r for r in runs if r["status"] == "running"]
    completed_runs = [r for r in runs if r["status"] == "completed"]
    latest_by_key: dict[str, dict[str, Any]] = {}
    for r in runs:
        key = str(r.get("polarity") or r["runId"])
        if key not in latest_by_key:
            latest_by_key[key] = r
    latest_values = list(latest_by_key.values())
    failed_latest = [r for r in latest_values if r["status"] in {"failed", "interrupted"}]

    stage_stale = False
    if running_runs:
        active = running_runs[0]
        stage_status = "running"
        detail = f"{active['runId']}: {active['message']}" if _is_en() else f"{active['runId']}：{active['message']}"
        if completed_runs:
            detail += _t(f"（已完成 {len(completed_runs)} 批）", f" ({len(completed_runs)} batch(es) completed)")
    elif failed_latest:
        fail = failed_latest[0]
        stage_status = "failed"
        stage_stale = bool(fail.get("stale"))
        detail = f"{fail['runId']}: {fail['message']}" if _is_en() else f"{fail['runId']}：{fail['message']}"
    elif completed_runs:
        stage_status = "completed"
        labels = [r["runId"] for r in completed_runs]
        detail = _t(
            f"已完成 {len(completed_runs)} 批（{', '.join(labels[:3])}）",
            f"Completed {len(completed_runs)} batch(es) ({', '.join(labels[:3])})",
        )
    else:
        stage_status = "pending"
        detail = None

    return {
        "id": "msdial",
        "title": msdial_title,
        "status": stage_status,
        "detail": detail,
        "stale": stage_stale,
        "runs": runs[:10],
        "requiresReview": False,
        "reviewed": False,
        "outputDir": portable_path(msdial_root),
        "hint": msdial_hint,
    }


def workspace_status() -> dict[str, Any]:
    """汇总当前项目 outputs/ 下的 8 阶段真实产物与科研审核表状态。"""
    out = get_output_root()
    pending_reviews = reviews.discover_reviews(out)
    metadata_reviewed = (out / "metadata" / "sample_metadata_review.json").is_file()
    pathway_reviews = [r for r in pending_reviews if r["kind"] == "pathway"]
    pathway_reviewed = bool(pathway_reviews) and all(r["alreadyApproved"] for r in pathway_reviews)
    identity_reviews = [r for r in pending_reviews if r["kind"] == "identity"]
    knowledge_reviews = [r for r in pending_reviews if r["kind"] == "knowledge"]
    mech_reviews = identity_reviews + knowledge_reviews
    identity_reviewed = bool(mech_reviews) and all(r["alreadyApproved"] for r in mech_reviews)

    msdial_stage = _inspect_msdial_stage(out / "msdial")
    stages = [
        _stage_entry("msconvert", _t("1. 格式转码", "1. Format Conversion"), out / "msconvert"),
        msdial_stage,
        _stage_entry(
            "metadata",
            _t("3. 样本分组审核", "3. Sample Group Review"),
            out / "metadata",
            requires_review=True,
            reviewed=metadata_reviewed,
            ready_hint=_t(
                "需在科研审核台签字批准后才可进入质控",
                "Requires sign-off in Scientific Review before QC",
            ),
        ),
        _stage_entry("qc", _t("4. 质控与预处理", "4. QC & Preprocessing"), out / "qc"),
        _stage_entry("differential", _t("5. 差异统计分析", "5. Differential Analysis"), out / "differential"),
        _stage_entry(
            "pathway",
            _t("6. 代谢汇总与通路", "6. Summary & Pathways"),
            out / "pathway" if (out / "pathway").is_dir() else out / "pathway_mapping",
            requires_review=True,
            reviewed=pathway_reviewed,
            ready_hint=_t("KEGG ID 映射须审核批准", "KEGG ID mappings require approval"),
        ),
        _stage_entry(
            "mechanism",
            _t("7. 环境筛查与机制", "7. Screening & Mechanisms"),
            out / "mechanism" if (out / "mechanism").is_dir() else out / "evidence_chains",
            requires_review=bool(mech_reviews),
            reviewed=identity_reviewed,
            ready_hint=_t("候选证据链、身份与机制知识审核", "Review evidence chains, identities & mechanisms"),
        ),
        _stage_entry("report", _t("8. 科学报告", "8. Scientific Report"), out / "report"),
    ]

    artifacts: list[dict[str, Any]] = []
    if out.is_dir():
        out_resolved = out.resolve()
        revisions_dir = (out_resolved / "reviews" / "revisions").resolve()
        noisy_suffixes = {".mdmsp", ".mdpeak", ".abf", ".dcl", ".mtd", ".tmp", ".qs", ".rds", ".bak"}

        def _is_noisy(path: Path, rel_lower: str) -> bool:
            parts = rel_lower.split("/")
            head = parts[0] if parts else ""
            suffix = path.suffix.lower()
            return (
                "/raw_results/" in f"/{rel_lower}"
                or head.endswith("_backup")
                or suffix in noisy_suffixes
                or suffix.startswith(".bak")
            )

        def _artifact_priority(path: Path) -> tuple[int, int, float]:
            rel = path.relative_to(out_resolved).as_posix().lower()
            parts = rel.split("/")
            head = parts[0] if parts else ""
            suffix = path.suffix.lower()
            if "raw_results" in parts or head in {"_logs", "_manifests", "curated_mzml"} or _is_noisy(path, rel):
                tier = 90
            elif head in {"report", "supplemental", "figures", "delivery"} or suffix in {".md", ".png", ".svg", ".pdf", ".zip"}:
                tier = 0
            elif head in {"mechanism", "mechanism_review", "exposome_integration", "pathway", "pathway_mapping", "environmental_screening", "metabolite_summary"}:
                tier = 10
            elif head in {"differential", "qc", "metadata"}:
                tier = 20
            elif head == "msdial":
                tier = 40 if suffix in {".csv", ".json", ".txt"} else 80
            else:
                tier = 30
            ext_rank = 0 if suffix == ".md" else 1 if suffix in {".pdf", ".png", ".svg", ".jpg", ".jpeg"} else 2 if suffix in {".csv", ".tsv", ".xlsx"} else 3
            return (tier, ext_rank, -path.stat().st_mtime)

        files = []
        for path in out.rglob("*"):
            if not path.is_file():
                continue
            resolved = path.resolve()
            if resolved.is_relative_to(revisions_dir) or resolved.name.startswith("."):
                continue
            rel_lower = resolved.relative_to(out_resolved).as_posix().lower()
            if _is_noisy(resolved, rel_lower):
                continue
            files.append(resolved)
        files.sort(key=_artifact_priority)
        for path in files[:120]:
            rel = portable_path(path)
            artifacts.append(
                {
                    "id": hashlib.sha256(rel.encode("utf-8")).hexdigest()[:16],
                    "name": path.name,
                    "path": rel,
                    "extension": path.suffix.lower(),
                    "size": path.stat().st_size,
                    "updatedAt": int(path.stat().st_mtime * 1000),
                }
            )

    return {
        "outputRoot": str(out),
        "stages": stages,
        "reviews": pending_reviews,
        "artifacts": artifacts,
    }


def preview_artifact(rel_or_abs: str, offset: int = 0, limit: int = 50) -> dict[str, Any]:
    path = resolve_input_path(rel_or_abs)
    if not path.is_file():
        raise FileNotFoundError(_t(f"产物文件不存在：{rel_or_abs}", f"Artifact file not found: {rel_or_abs}"))
    name = path.name.lower()
    if name.endswith((".png", ".jpg", ".jpeg", ".webp", ".svg")):
        return {"kind": "image", "path": portable_path(path), "name": path.name}
    if path.stat().st_size > 20 * 1024 * 1024:
        return {"kind": "download", "message": _t("文件较大（>20 MB），请直接下载查看。", "File is large (>20 MB). Download it to view."), "path": portable_path(path)}
    if name.endswith((".csv", ".tsv", ".csv.gz", ".tsv.gz")):
        table = pd.read_csv(
            path,
            sep="\t" if ".tsv" in name else ",",
            skiprows=range(1, offset + 1),
            nrows=limit + 1,
            dtype=str,
            keep_default_na=False,
            encoding="utf-8-sig",
        )
        return {
            "kind": "table",
            "columns": table.columns[:30].tolist(),
            "rows": json.loads(table.iloc[:limit, :30].to_json(orient="values", force_ascii=False)),
            "truncated": len(table.columns) > 30,
            "hasMore": len(table) > limit,
            "offset": offset,
            "limit": limit,
        }
    if name.endswith((".json", ".txt", ".md", ".log")):
        with path.open("r", encoding="utf-8-sig", errors="replace") as stream:
            text = stream.read(60001)
        return {
            "kind": "text",
            "text": text[:60000],
            "truncated": len(text) > 60000,
            "format": "markdown" if name.endswith(".md") else "plain",
        }
    return {"kind": "download", "message": _t("当前格式不支持在线预览，请下载查看。", "This format does not support inline preview. Download it to view."), "path": portable_path(path)}


def _json_input(args_json: str | None, args_file: Path | None) -> dict[str, Any]:
    if args_file is not None:
        raw = args_file.read_text(encoding="utf-8")
        return json.loads(raw)
    if args_json:
        return json.loads(args_json)
    return {}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=_t("MobileSci 代谢组学领域引擎 CLI", "MobileSci metabolomics domain engine CLI"))
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("check-env", help=_t("检查本地/容器运行时环境、格式转码器、MS-DIAL 与 MetaboAnalystR 状态", "Check local/container runtime, converters, MS-DIAL, and MetaboAnalystR status"))

    scan_p = sub.add_parser("scan-inputs", help=_t("扫描指定数据目录的原始质谱文件、mzML 与导出矩阵", "Scan the data directory for raw MS files, mzML files, and exported matrices"))
    scan_p.add_argument("--path", required=True)

    sub.add_parser("workspace-status", help=_t("汇总当前项目输出目录的 8 阶段状态、待审核表和产物列表", "Summarize 8-stage workspace status, pending review tables, and artifacts"))
    sub.add_parser("list-tools", help=_t("列出全部确定性代谢组学生信工具", "List all deterministic metabolomics bioinformatics tools"))

    run_p = sub.add_parser("run-tool", help=_t("运行指定的确定性代谢组学工具", "Run the specified deterministic metabolomics tool"))
    run_p.add_argument("--tool", required=True, choices=sorted(TOOL_REGISTRY))
    run_p.add_argument("--args-json")
    run_p.add_argument("--args-file", type=Path)

    sub.add_parser("review-list", help=_t("列出当前项目下可审核 CSV 表", "List reviewable CSV tables in the current project"))

    r_get = sub.add_parser("review-get", help=_t("读取单个审核表内容与校验报告", "Read a single review table and its validation report"))
    r_get.add_argument("--file-id", required=True)
    r_get.add_argument("--offset", type=int, default=0)
    r_get.add_argument("--limit", type=int, default=50)

    r_save = sub.add_parser("review-save", help=_t("保存审核表草稿（带 SHA-256 并发锁与审计备份）", "Save review table draft with SHA-256 optimistic lock and audit backup"))
    r_save.add_argument("--file-id", required=True)
    r_save.add_argument("--payload-json")
    r_save.add_argument("--payload-file", type=Path)

    r_val = sub.add_parser("review-validate", help=_t("重新校验样本分组审核表", "Re-validate the sample grouping review table"))
    r_val.add_argument("--file-id", required=True)
    r_val.add_argument("--sha256", required=True)

    r_app = sub.add_parser("review-approve", help=_t("签字批准审核表（仅限用户确认提交）", "Approve a review table (explicit user confirmation only)"))
    r_app.add_argument("--file-id", required=True)
    r_app.add_argument("--payload-json")
    r_app.add_argument("--payload-file", type=Path)

    prev_p = sub.add_parser("preview-artifact", help=_t("安全预览产物文件", "Safely preview an artifact file"))
    prev_p.add_argument("--path", required=True)
    prev_p.add_argument("--offset", type=int, default=0)
    prev_p.add_argument("--limit", type=int, default=50)

    args = parser.parse_args(argv)
    try:
        if args.command == "check-env":
            payload: Any = check_environment()
        elif args.command == "scan-inputs":
            payload = scan_inputs(args.path)
        elif args.command == "workspace-status":
            payload = workspace_status()
        elif args.command == "list-tools":
            payload = [
                {
                    "name": spec.name,
                    "description": spec.description,
                    "inputSchema": spec.schema.model_json_schema(),
                }
                for spec in TOOL_SPECS
            ]
        elif args.command == "run-tool":
            payload = run_tool(args.tool, _json_input(args.args_json, args.args_file))
        elif args.command == "review-list":
            payload = reviews.discover_reviews()
        elif args.command == "review-get":
            target = reviews.resolve_review_by_id(args.file_id)
            payload = reviews.document(target, offset=args.offset, limit=args.limit)
        elif args.command == "review-save":
            body = _json_input(args.payload_json, args.payload_file)
            target = reviews.resolve_review_by_id(args.file_id)
            reviews.save_draft(target, body["sha256"], body["edits"])
            payload = reviews.document(target)
        elif args.command == "review-validate":
            target = reviews.resolve_review_by_id(args.file_id)
            result = reviews.validate_review(target, args.sha256)
            doc = reviews.document(target)
            doc["message"] = result.get("message", "")
            payload = doc
        elif args.command == "review-approve":
            body = _json_input(args.payload_json, args.payload_file)
            target = reviews.resolve_review_by_id(args.file_id)
            reviews.approve(
                target,
                body["sha256"],
                body["reviewer"],
                body["evidence"],
                body.get("selected_rows") or [],
                body.get("options") or {},
            )
            doc = reviews.document(target)
            doc["message"] = _t("审核已签字批准并记录审计日志。", "Review approved and recorded in the audit log.")
            payload = doc
        elif args.command == "preview-artifact":
            payload = preview_artifact(args.path, offset=args.offset, limit=args.limit)
        else:
            raise ValueError(f"未知子命令：{args.command}")
    except reviews.ReviewConflict as exc:
        print(json.dumps({"error": str(exc), "code": "conflict"}, ensure_ascii=False), file=sys.stderr)
        return 49
    except Exception as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1

    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    raise SystemExit(main())
