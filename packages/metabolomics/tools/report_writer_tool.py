"""基于完整分析产物生成可追溯的中文科学报告。"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys
from typing import Any, Literal
from uuid import uuid4

import pandas as pd

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if __package__ in {None, ""} and str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from analysis.reporting import (KNOWLEDGE_COLUMNS, ReportAnalysis, ReportInput,
                                boolean, data_evidence, get_boundaries, records, render_report,
                                validate_differential, validate_knowledge)
from analysis.pathway import PathwayConfig, audit_backend, prepare_compounds, validate_summary
from i18n import t as _t
from storage_paths import portable_path, resolve_input_path, resolve_output_path, safe_replace


TABLE_NAMES = ("analysis_overview", "differential_findings", "pathway_findings", "evidence",
               "knowledge_evidence", "claim_evidence_map")
FILENAMES = {**{name: f"{name}.csv" for name in TABLE_NAMES},
             "scientific_report": "scientific_report.md", "report_data": "report_data.json",
             "report_manifest": "report_manifest.json"}


def file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class ReportSources:
    """先记录读取文件的指纹，发布前再次核对；不遍历数据目录。"""

    def __init__(self) -> None:
        self.files: dict[Path, dict[str, Any]] = {}

    def add(self, value: str | Path, expected: str | None = None) -> Path:
        path = resolve_input_path(value)
        actual = file_hash(path)
        if expected is not None and actual != expected:
            raise ValueError(_t(f"输入哈希不匹配：{portable_path(path)}", f"Input hash mismatch: {portable_path(path)}"))
        if path in self.files and actual != self.files[path]["sha256"]:
            raise ValueError(_t(f"读取期间输入变化：{portable_path(path)}", f"Input changed while reading: {portable_path(path)}"))
        self.files[path] = {"path": portable_path(path), "sha256": actual, "bytes": path.stat().st_size}
        return path

    def json(self, value: str | Path) -> dict[str, Any]:
        path = self.add(value)
        def reject_constant(value: str) -> None:
            raise ValueError(_t(f"JSON 不允许非有限数字：{value}", f"JSON does not allow non-finite numbers: {value}"))
        result = json.loads(path.read_text("utf-8-sig"), parse_constant=reject_constant)
        if not isinstance(result, dict):
            raise ValueError(_t(f"需要 JSON 对象：{path.name}", f"A JSON object is required: {path.name}"))
        return result

    def csv(self, value: str | Path) -> pd.DataFrame:
        return pd.read_csv(self.add(value), low_memory=False,
                           dtype={"feature_id": "string", "entity_id": "string", "pathway_id": "string"})

    def verify(self) -> None:
        for path, fingerprint in self.files.items():
            if file_hash(path) != fingerprint["sha256"]:
                raise ValueError(_t(f"生成期间输入变化：{portable_path(path)}", f"Input changed during generation: {portable_path(path)}"))


@dataclass
class ReportArtifacts:
    artifacts: dict[str, Path]
    summary: dict[str, Any]
    warnings: list[str]
    status: str = "completed"


def _same_table(actual: pd.DataFrame, expected: pd.DataFrame, keys: list[str], label: str) -> None:
    if set(actual) != set(expected):
        raise ValueError(_t(f"{label} 字段与已核验数据不一致。", f"{label} columns do not match verified data."))
    actual, expected = actual.copy(), expected.copy()
    for col in expected:
        if pd.api.types.is_bool_dtype(expected[col]):
            actual[col] = boolean(actual[col], col)
        elif pd.api.types.is_numeric_dtype(expected[col]):
            actual[col] = pd.to_numeric(actual[col], errors="raise")
        else:
            actual[col] = actual[col].fillna("").astype(str)
            expected[col] = expected[col].fillna("").astype(str)
    try:
        pd.testing.assert_frame_equal(actual.sort_values(keys).reset_index(drop=True)[expected.columns],
                                      expected.sort_values(keys).reset_index(drop=True),
                                      check_dtype=False, rtol=1e-9, atol=0)
    except AssertionError as exc:
        raise ValueError(_t(f"{label} 与已核验数据不一致。", f"{label} does not match verified data.")) from exc


def _collect_report_figures(destination: Path, manifest: ReportInput, data: dict[str, Any],
                            sources: ReportSources) -> list[dict[str, Any]]:
    collected: list[dict[str, Any]] = []
    seen: set[Path] = set()

    def register(fig_path: Path, section: str, title: str, caption: str,
                 analysis_id: str | None = None) -> dict[str, Any] | None:
        try:
            resolved = fig_path.resolve()
        except OSError:
            return None
        if not resolved.is_file() or resolved.is_relative_to(destination.resolve()):
            return None
        if resolved in seen:
            return None
        seen.add(resolved)
        rel = os.path.relpath(resolved, destination.resolve()).replace("\\", "/")
        item: dict[str, Any] = {
            "path": rel,
            "title": title,
            "caption": caption,
            "section": section,
            "sha256": file_hash(resolved),
            "bytes": resolved.stat().st_size,
        }
        if analysis_id:
            item["analysis_id"] = analysis_id
        collected.append(item)
        return item

    # 1. Per-analysis QC diagnostic plots bound to each verified M05 qc_report.
    for entry, analysis in zip(manifest.analyses, data.get("analyses", [])):
        diff_dir = resolve_input_path(entry.differential_dir)
        qc_report_entry = None
        diff_report_path = diff_dir / "differential_report.json"
        if diff_report_path in sources.files:
            try:
                diff_report = json.loads(diff_report_path.read_text("utf-8-sig"))
                qc_report_entry = (diff_report.get("inputs") or {}).get("qc_report")
            except (OSError, ValueError):
                qc_report_entry = None
        qc_plot: Path | None = None
        if isinstance(qc_report_entry, dict) and qc_report_entry.get("path"):
            try:
                candidate = resolve_input_path(qc_report_entry["path"]).parent / "qc_diagnostics.png"
                if candidate.is_file():
                    qc_plot = candidate
            except (ValueError, OSError):
                qc_plot = None
        if qc_plot is not None:
            item = register(
                qc_plot,
                section="qc",
                title=_t(f"{entry.analysis_id} QC 诊断图", f"{entry.analysis_id} QC diagnostics plot"),
                caption=_t(f"图：{entry.analysis_id}（{entry.ion_mode}）质控诊断（QC RSD 分布、PCA 与样本检出/缺失概览）。", f"Figure: {entry.analysis_id} ({entry.ion_mode}) QC diagnostics (QC RSD distribution, PCA, and sample detection/missingness overview)."),
                analysis_id=entry.analysis_id,
            )
            if item is not None:
                analysis["figures"] = [item]

    # 2. Pathway-level plots sitting beside verified pathway directories.
    for entry in manifest.analyses:
        if not entry.pathway_dir:
            continue
        pdir = resolve_input_path(entry.pathway_dir)
        if pdir.is_dir():
            for png in sorted(pdir.glob("*.png")):
                register(
                    png,
                    section="pathway",
                    title=_t(f"{entry.analysis_id} 通路富集图：{png.stem}", f"{entry.analysis_id} pathway enrichment plot: {png.stem}"),
                    caption=_t(f"图：{entry.analysis_id} 通路富集结果可视化（{png.name}）。", f"Figure: {entry.analysis_id} pathway enrichment results visualization ({png.name})."),
                    analysis_id=entry.analysis_id,
                )

    # 3. Publication figures exported under sibling outputs/figures/.
    figures_dir = destination.parent / "figures"
    if figures_dir.is_dir():
        for png in sorted(figures_dir.glob("*.png")):
            register(
                png,
                section="figures",
                title=png.stem,
                caption=_t(f"图：{png.stem}（发表级科研图表，源文件 {png.name}）。", f"Figure: {png.stem} (publication-grade scientific figure; source file {png.name})."),
            )

    # 4. Supplemental descriptive overview plot under sibling outputs/supplemental/.
    sup_overview = destination.parent / "supplemental" / "supplemental_overview.png"
    if sup_overview.is_file():
        register(
            sup_overview,
            section="supplemental",
            title=_t("补充分析汇总图", "Supplemental analysis overview"),
            caption=_t("图：补充分析汇总（描述性去重化合物来源分类与 MS/MS 确认污染物时间趋势；非正式因果推断）。", "Figure: supplemental analysis overview (descriptive deduplicated compound source classification and temporal trends of MS/MS-confirmed contaminants; not formal causal inference)."),
        )

    return collected


def _load_summary(sources: ReportSources, directory: str,
                  analyses: list[tuple[ReportAnalysis, dict[str, Any], pd.DataFrame, str]]) -> tuple[dict[str, pd.DataFrame], dict]:
    folder = resolve_input_path(directory)
    report = sources.json(folder / "summary_report.json")
    if report.get("is_mock") is True:
        raise ValueError(_t("正式报告不能使用 mock 汇总。", "A formal report cannot use a mock summary."))
    tables = {name: sources.csv(folder / f"{name}.csv") for name in
              ("feature_evidence", "metabolite_feature_map", "metabolite_changes")}
    validate_summary(tables, report)
    published = {resolve_input_path(item["path"]): item["sha256"] for item in report.get("inputs", [])}
    evidence = tables["feature_evidence"]
    for entry, _, table, comparison in analyses:
        base = resolve_input_path(entry.differential_dir)
        for name in ("differential_results.csv", "differential_report.json"):
            path = base / name
            if published.get(path) != sources.files[path]["sha256"]:
                raise ValueError(_t("汇总未绑定当前 M06 文件哈希，不能混用不同运行。", "The summary is not bound to the current M06 file hashes; runs cannot be mixed."))
        changes = tables["metabolite_changes"]
        selected = changes.loc[changes.comparison.eq(comparison) & changes.feature_key.str.startswith(entry.ion_mode + ":")]
        if selected.empty:
            raise ValueError(_t("汇总缺少当前模式/比较。", "The summary is missing the current mode/comparison."))
        selected = selected.copy()
        selected["feature_id"] = selected.feature_key.str.removeprefix(entry.ion_mode + ":")
        cols = ["feature_id", "p_value", "fdr_bh", "significant"]
        if "log2fc" in table:
            cols.append("log2fc")
        expected = table.loc[table.feature_id.isin(selected.feature_id), cols]
        _same_table(selected[cols], expected, ["feature_id"], _t("汇总代表特征统计", "summary representative feature statistics"))
        annotations = evidence.set_index("feature_key")
        keys = entry.ion_mode + ":" + table.feature_id
        if not keys.isin(annotations.index).all():
            raise ValueError(_t("汇总缺少 M06 特征证据。", "The summary is missing M06 feature evidence."))
        table["annotation_basis"] = keys.map(annotations.annotation_basis)
        table["quality_flags"] = keys.map(annotations.quality_flags) if "quality_flags" in annotations else _t("未提供", "Not provided")
    return tables, report


_KEGG_ORGANISM_NAMES: dict[str, str] = {
    "hsa": "homo sapiens",
    "mmu": "mus musculus",
    "rno": "rattus norvegicus",
    "dre": "danio rerio",
    "cel": "caenorhabditis elegans",
    "dme": "drosophila melanogaster",
    "sce": "saccharomyces cerevisiae",
}


def _same_organism(pathway_organism: Any, study_organism: str) -> bool:
    left = str(pathway_organism or "").strip().lower()
    right = str(study_organism or "").strip().lower()
    if not left or not right:
        return False
    if left == right:
        return True
    return _KEGG_ORGANISM_NAMES.get(left, left) == _KEGG_ORGANISM_NAMES.get(right, right)


def _load_pathway(sources: ReportSources, entry: ReportAnalysis, comparison: str,
                   manifest: ReportInput, summary_tables: dict[str, pd.DataFrame]) -> tuple[pd.DataFrame, dict[str, Any]]:
    if not manifest.summary_dir:
        raise ValueError(_t("核验通路结果需要同源 summary_dir。", "Verifying pathway results requires the same source summary_dir."))
    folder = resolve_input_path(entry.pathway_dir)
    report = sources.json(folder / "analysis_report.json")
    if (report.get("pipeline") != "pathway_analysis" or report.get("success") is not True
            or report.get("analysis_completed") is not True or report.get("is_mock") is True
            or report.get("status") not in {"completed", "completed_no_significant_pathways"}):
        raise ValueError(_t("仅接受正式完成的非 mock 通路结果，prepared/failed/test_fixture 不可用于解释。", "Only formally completed, non-mock pathway results are accepted; prepared/failed/test_fixture cannot be interpreted."))
    if report.get("comparison") != comparison or not _same_organism(report.get("organism"), manifest.study.organism):
        raise ValueError(_t("通路比较/物种与本次报告不一致。", "Pathway comparison/organism does not match this report."))
    expected_files = {resolve_input_path(manifest.summary_dir) / name for name in
                      ("summary_report.json", "feature_evidence.csv", "metabolite_feature_map.csv", "metabolite_changes.csv")}
    inputs = report.get("inputs", [])
    if not isinstance(inputs, list) or not inputs:
        raise ValueError(_t("通路缺少输入指纹。", "Pathway results are missing input fingerprints."))
    paths = {sources.add(item["path"], item["sha256"]) for item in inputs}
    if not expected_files.issubset(paths) or len(paths - expected_files) != 1:
        raise ValueError(_t("通路未绑定当前汇总及唯一审核映射。", "Pathway results are not bound to the current summary and unique reviewed mapping."))
    config = PathwayConfig(**report["config"])
    compounds, _ = prepare_compounds(summary_tables["metabolite_changes"], sources.csv(next(iter(paths - expected_files))), comparison, config)
    fingerprints = report.get("backend_artifact_hashes", [])
    if not fingerprints:
        raise ValueError(_t("通路缺少原始后台文件指纹。", "Pathway results are missing raw backend file fingerprints."))
    verified = {sources.add(item["path"], item["sha256"]) for item in fingerprints}
    raw = folder / "backend_raw"
    required = {raw / name for name in ("background_accepted.txt", "pathway_membership.csv", "ora_results.csv", "backend_report.json")}
    if config.backend == "local":
        required.add(raw / "library_membership.csv")
    if not required.issubset(verified):
        raise ValueError(_t("通路后台核心文件缺少哈希。", "Pathway backend core files are missing hashes."))
    backend = sources.json(raw / "backend_report.json")
    expected_backend_name = "python_ora" if config.backend == "python_ora" else "MetaboAnalystR"
    if (backend.get("success") is not True or backend.get("backend") != expected_backend_name
            or backend.get("is_mock") is True or backend.get("execution_mode") != config.backend):
        raise ValueError(_t("通路后台模式无效或为 mock。", "Pathway backend mode is invalid or mock."))
    accepted = set((raw / "background_accepted.txt").read_text("utf-8").splitlines())
    if not accepted.issubset(set(compounds.kegg_id)):
        raise ValueError(_t("通路背景含未批准的化合物。", "The pathway background contains unapproved compounds."))
    results, members, background = audit_backend(compounds[compounds.kegg_id.isin(accepted)],
        sources.csv(raw / "pathway_membership.csv"), sources.csv(raw / "ora_results.csv"),
        comparison, report["organism"], config,
        sources.csv(raw / "library_membership.csv") if config.backend == "local" else None)
    _same_table(sources.csv(folder / "pathway_results.csv"), results, ["pathway_id"], _t("通路结果", "pathway results"))
    _same_table(sources.csv(folder / "pathway_members.csv"), members, ["pathway_id", "kegg_id"], _t("通路成员", "pathway members"))
    result = results.copy()
    summary = report.get("summary", {})
    if (summary.get("tested_pathways") != len(results)
            or summary.get("background_size") != len(background)
            or summary.get("query_size") != int(background.significant.sum())
            or summary.get("significant_pathways") != int(results.significant.sum())
            or (report["status"] == "completed_no_significant_pathways") != (not results.significant.any())):
        raise ValueError(_t("通路完成状态/计数与实际结果不一致。", "Pathway completion status/counts do not match actual results."))
    result["analysis_id"] = entry.analysis_id
    info = {"analysis_id": entry.analysis_id, "comparison": comparison, "organism": report["organism"],
            "status": report["status"], "backend": config.backend, "summary": report["summary"],
            "config": report["config"], "fdr_scope": report["fdr_scope"],
            "library_snapshot": report.get("library_snapshot"), "warnings": report.get("warnings", [])}
    return result, info


def build_analysis_bundle(sources: ReportSources, manifest: ReportInput, allow_legacy: bool) -> tuple[dict, dict[str, pd.DataFrame]]:
    """复用的完整分析证据加载器；不导入机制产物或调用模型。"""
    warnings = get_boundaries()
    loaded, overview, analysis_info = [], [], []
    seen = set()
    scales = set()
    m05_by_mode: dict[str, str] = {}
    for entry in manifest.analyses:
        folder = resolve_input_path(entry.differential_dir)
        report = sources.json(folder / "differential_report.json")
        path = folder / "differential_results.csv"
        table = sources.csv(path)
        comparison = validate_differential(table, report, manifest.study.design)
        expected = report.get("output_hashes", {}).get("differential_results")
        if expected:
            sources.add(path, expected)
        elif not allow_legacy:
            raise ValueError(_t("M06 缺少输出哈希；如确需历史兼容，请显式 allow_legacy=true。", "M06 is missing output hashes; set allow_legacy=true explicitly if historical compatibility is required."))
        else:
            warnings.append(_t(f"{entry.analysis_id}: 历史 M06 无输出哈希，仅检查字段、计数及阈值；来源绑定能力有限。", f"{entry.analysis_id}: legacy M06 has no output hashes; only fields, counts, and thresholds were checked, so source binding is limited."))
        qc_source = report.get("inputs", {}).get("qc_report")
        if isinstance(qc_source, dict) and qc_source.get("sha256"):
            sources.add(qc_source["path"], qc_source["sha256"])
            if entry.ion_mode in m05_by_mode and m05_by_mode[entry.ion_mode] != qc_source["sha256"]:
                raise ValueError(_t("同一模式的多个比较必须来自同一版 M05，不能混用运行。", "Multiple comparisons for the same mode must come from the same M05 run; runs cannot be mixed."))
            m05_by_mode[entry.ion_mode] = qc_source["sha256"]
        else:
            warnings.append(_t(f"{entry.analysis_id}: 未记录 M05 报告哈希，无法独立核对该比较的上游运行身份。", f"{entry.analysis_id}: M05 report hash is missing; upstream run identity for this comparison cannot be independently verified."))
        key = (entry.ion_mode, comparison)
        if key in seen:
            raise ValueError(_t("同一模式/比较不得重复纳入。", "The same mode/comparison cannot be included twice."))
        seen.add(key)
        if "ion_mode" in table and not table.ion_mode.eq(entry.ion_mode).all():
            raise ValueError(_t("M06 ion_mode 与输入清单不一致。", "M06 ion_mode does not match the input manifest."))
        loaded.append((entry, report, table, comparison))
        provenance = report.get("input_provenance", {})
        scales.add((provenance.get("quantification_type", "unknown"), provenance.get("area_type")))
        if not provenance:
            warnings.append(_t(f"{entry.analysis_id}: 未记录定量/预处理来源。", f"{entry.analysis_id}: quantification/preprocessing provenance is missing."))
        warnings.extend(f"{entry.analysis_id}: {w}" for w in report.get("warnings", []))
        summary = report["summary"]
        overview.append({"analysis_id": entry.analysis_id, "ion_mode": entry.ion_mode, "comparison": comparison,
            "design": report["analysis_design"], "input_features": len(table), "valid_tests": int(table.p_value.notna().sum()),
            "significant_features": int(table.significant.sum()), "quantification_type": provenance.get("quantification_type", _t("未记录", "Not recorded")),
            "area_type": provenance.get("area_type", _t("未记录", "Not recorded"))})
        analysis_info.append({"analysis_id": entry.analysis_id, "ion_mode": entry.ion_mode, "comparison": comparison,
            "design": report["analysis_design"], "comparison_definition": report["comparison"],
            **{name: report.get(name, {}) for name in ("sample_counts", "statistics", "thresholds", "input_provenance", "design_diagnostics")},
            "summary": summary, "quantification_evidence": report.get("quantification_evidence", {})})
    if len(scales) > 1:
        raise ValueError(_t("不同定量类型/面积口径不能混入同一报告，请分开生成。", "Different quantification types/area bases cannot be mixed in one report; generate separate reports."))
    summary_tables: dict[str, pd.DataFrame] = {}
    summary_info = None
    if manifest.summary_dir:
        summary_tables, summary_report = _load_summary(sources, manifest.summary_dir, loaded)
        summary_info = {k: summary_report.get(k) for k in ("summary", "statistical_unit", "grouping_policy", "historical_input_identity")}
        warnings.extend(summary_report.get("warnings", []))
    evidences, findings, pathways, pathway_info = [], [], [], []
    for entry, report, table, comparison in loaded:
        path = resolve_input_path(entry.differential_dir) / "differential_results.csv"
        evidences.append(data_evidence(table, entry, comparison, "feature", portable_path(path), sources.files[path]["sha256"]))
        # 完整附表只移除样本/谱图等非解释字段，保留关键统计、置信区间和质量字段。
        columns = [col for col in table if col in {"feature_id", "Metabolite name", "log2fc", "fold_change", "p_value", "fdr_bh", "significant",
                   "test_status", "ci_lower_log2fc", "ci_upper_log2fc", "n_pairs", "n_subjects", "annotation_basis", "quality_flags",
                   "partial_eta_squared", "f_statistic", "p_gg", "qc_filter_status", "review_reason", "imputed_fraction_selected_visits"}
                   or col in {"hedges_g", "cohen_dz", "standard_error", "paired_t", "paired_df", "welch_t", "welch_df", "ols_t", "ols_df",
                              "df_time", "df_error", "epsilon_gg", "df_time_gg", "df_error_gg", "p_uncorrected",
                              "n_reference", "n_target", "n_subjects_missing_feature", "n_pairs_before_imputation",
                              "negative_area_count", "gap_filled_fraction", "abnormal_gap_fill_count", "qc_rsd_percent"}
                   or col.startswith(("n_native_detected__", "n_imputed__", "detection_rate__", "mean_log2__", "mean_reference_", "mean_target_"))]
        findings.append(table[columns].assign(analysis_id=entry.analysis_id, ion_mode=entry.ion_mode, comparison=comparison))
        if entry.pathway_dir:
            result, info = _load_pathway(sources, entry, comparison, manifest, summary_tables)
            pathways.append(result)
            pathway_info.append(info)
            warnings.extend(f"{entry.analysis_id}: {w}" for w in info["warnings"])
            path = resolve_input_path(entry.pathway_dir) / "pathway_results.csv"
            evidences.append(data_evidence(result, entry, comparison, "pathway", portable_path(path), sources.files[path]["sha256"]))
    evidence = pd.concat(evidences, ignore_index=True)
    knowledge = pd.DataFrame(columns=[*KNOWLEDGE_COLUMNS, "data_evidence_id", "significant"])
    if manifest.knowledge_csv:
        knowledge = validate_knowledge(sources.csv(manifest.knowledge_csv).astype("string"), evidence, manifest.study)
    if knowledge.empty:
        warnings.append(_t("未提供已审核机制知识；不能据此生成有外部依据的机制假说。", "No reviewed mechanism knowledge was provided; no externally grounded mechanistic hypothesis can be generated."))
    if manifest.study.exposure_context in {"未提供", "Not provided", ""}:
        warnings.append(_t("未提供暴露背景或剂量证据，不进行特定暴露归因。", "No exposure context or dose evidence was provided; no specific exposure attribution is made."))
    if manifest.study.disease_context in {"未提供", "Not provided", ""}:
        warnings.append(_t("未提供疾病背景或表型证据，不作疾病机制结论。", "No disease context or phenotype evidence was provided; no disease mechanism conclusions are drawn."))
    data = {"schema_version": 1, "created_at": datetime.now(timezone.utc).isoformat(), "study": manifest.study.model_dump(), "analyses": analysis_info,
            "summary": summary_info, "pathways": pathway_info, "claims": [],
            "warnings": list(dict.fromkeys(warnings)), "review_status": "needs_review"}
    tables = {"analysis_overview": pd.DataFrame(overview), "differential_findings": pd.concat(findings, ignore_index=True),
              "pathway_findings": pd.concat(pathways, ignore_index=True) if pathways else pd.DataFrame(columns=["analysis_id", "pathway_id", "significant"]),
              "evidence": evidence, "knowledge_evidence": knowledge,
              "claim_evidence_map": pd.DataFrame(columns=["claim_id", "evidence_id", "kind", "analysis_id", "entity_id", "source_id"])}
    return data, tables


def run_report_pipeline(manifest_path: str | Path | None = None, output_dir: str | Path = "outputs/scientific_report",
                        *, report_input: dict[str, Any] | None = None, narrative_mode: Literal["template", "qwen"] = "template",
                        top_n: int = 20, allow_legacy: bool = False, narrative_client: Any = None,
                        mechanism_dir: str | None = None, evidence_chain_dir: str | None = None) -> ReportArtifacts:
    """二选一输入：JSON 清单或内联 report_input。默认无网络，拒绝覆盖已有目录。"""
    if (manifest_path is None) == (report_input is None):
        raise ValueError(_t("必须且只能提供 manifest_path 或 report_input。", "Provide exactly one of manifest_path or report_input."))
    if narrative_mode not in {"template", "qwen"} or isinstance(top_n, bool) or not isinstance(top_n, int) or not 1 <= top_n <= 100:
        raise ValueError(_t("narrative_mode 须为 template/qwen，top_n 须为 1~100 整数。", "narrative_mode must be template/qwen and top_n must be an integer from 1 to 100."))
    if not isinstance(allow_legacy, bool):
        raise ValueError(_t("allow_legacy 必须是布尔值。", "allow_legacy must be a boolean."))
    destination = resolve_output_path(output_dir)
    if destination.exists():
        raise FileExistsError(_t(f"报告目录已存在，请使用新目录：{portable_path(destination)}", f"Report directory already exists; use a new directory: {portable_path(destination)}"))
    sources = ReportSources()
    manifest = ReportInput.model_validate(sources.json(manifest_path) if manifest_path is not None else report_input)
    if mechanism_dir is not None:
        if manifest.mechanism_dir is not None and resolve_input_path(manifest.mechanism_dir) != resolve_input_path(mechanism_dir):
            raise ValueError(_t("机制目录参数与清单冲突。", "mechanism_dir conflicts with the manifest."))
        manifest = manifest.model_copy(update={"mechanism_dir": mechanism_dir})
    if manifest.mechanism_dir and (manifest.knowledge_csv is not None or narrative_mode != "template"):
        raise ValueError(_t("mechanism_dir 不得与旧 knowledge_csv 或报告 Qwen 改写模式混用。", "mechanism_dir cannot be combined with legacy knowledge_csv or Qwen narrative mode."))
    if evidence_chain_dir is not None:
        if manifest.evidence_chain_dir and resolve_input_path(manifest.evidence_chain_dir) != resolve_input_path(evidence_chain_dir):
            raise ValueError(_t("证据链目录参数与清单冲突。", "evidence_chain_dir conflicts with the manifest."))
        manifest = manifest.model_copy(update={"evidence_chain_dir": evidence_chain_dir})
    if manifest.evidence_chain_dir and (manifest.mechanism_dir or manifest.knowledge_csv or narrative_mode != "template"):
        raise ValueError(_t("evidence_chain_dir 不得与旧机制/知识导入或报告 Qwen 改写混用。", "evidence_chain_dir cannot be combined with legacy mechanism/knowledge import or Qwen narrative mode."))
    data, tables = build_analysis_bundle(sources, manifest, allow_legacy)
    if any(path.is_relative_to(destination) for path in sources.files):
        raise ValueError(_t("报告输出不得包含输入。", "Report output must not contain inputs."))
    narrative_metadata: dict[str, Any] = {"mode": "template", "model_called": False}
    if manifest.evidence_chain_dir:
        from tools.evidence_chain_tool import load_chains_for_report
        data["evidence_chains"] = load_chains_for_report(sources, manifest.evidence_chain_dir, manifest, data, tables["evidence"])
        data["warnings"] = list(dict.fromkeys(w for w in data["warnings"] + data["evidence_chains"]["warnings"] if not (w.startswith("未提供已审核机制知识") or w.startswith("No reviewed mechanism knowledge"))))
        narrative_metadata = {"mode": "evidence_chain_import", "model_called": False, "review_status": "needs_review"}
    if manifest.mechanism_dir:
        from tools.mechanism_inference_tool import load_mechanism_package, knowledge_for_report
        package, mechanism_tables = load_mechanism_package(sources, manifest.mechanism_dir, manifest, data, tables["evidence"])
        data["claims"] = package["hypotheses"]
        data["mechanism"] = {key: package[key] for key in ("source_dir", "config", "generation", "summary", "review_status")}
        data["mechanism"].update({name: records(mechanism_tables[name]) for name in
                                  ("mechanism_candidates", "mechanism_relations", "evidence_gaps", "validation_plan", "identity_audit")})
        data["warnings"] = list(dict.fromkeys([w for w in data["warnings"] if not (w.startswith("未提供已审核机制知识") or w.startswith("No reviewed mechanism knowledge"))] + package["warnings"]))
        tables["knowledge_evidence"] = knowledge_for_report(mechanism_tables)
        tables["claim_evidence_map"] = mechanism_tables["claim_evidence_map"]
        narrative_metadata = {"mode": "mechanism_import", "model_called": False,
                              "mechanism_generation": package["generation"], "review_status": "needs_review"}
    if narrative_mode == "qwen":
        from llm import generate_report_narrative
        claims, narrative_metadata = generate_report_narrative(data, tables, top_n, client=narrative_client)
        data["claims"] = claims
        data["warnings"].append(_t("Qwen 解释仅通过结构与证据 ID 关联校验；语义及文献适用性仍需人工审核。", "Qwen interpretations passed only structural and evidence-ID linkage checks; semantic and literature applicability still require manual review."))
        rows = []
        catalog = {row["evidence_id"]: row for row in records(tables["evidence"])}
        catalog.update({row["knowledge_id"]: {**row, "kind": "knowledge"} for row in records(tables["knowledge_evidence"])})
        for claim in claims:
            for eid in claim["evidence_ids"]:
                item = catalog[eid]
                rows.append({"claim_id": claim["claim_id"], "evidence_id": eid, "kind": item["kind"],
                             "analysis_id": item["analysis_id"], "entity_id": item["entity_id"], "source_id": item.get("source_id", "")})
        tables["claim_evidence_map"] = pd.DataFrame(rows, columns=tables["claim_evidence_map"].columns)
    data["narrative"] = narrative_metadata
    figures = _collect_report_figures(destination, manifest, data, sources)
    if figures:
        data["figures"] = figures
    data["tables"] = {name: records(table) for name, table in tables.items()}
    markdown = render_report(data, tables, top_n)
    if "evidence_chains" in data:
        from tools.evidence_chain_tool import render_chain_report
        markdown += render_chain_report(data["evidence_chains"])
    sources.verify()
    summary = {"analyses": len(manifest.analyses), "feature_evidence_rows": int(tables["evidence"].kind.eq("feature").sum()),
               "pathway_analyses": len(data["pathways"]), "hypotheses": len(data["claims"]), "review_status": "needs_review"}
    if figures:
        summary["figures"] = len(figures)
    if "evidence_chains" in data:
        summary["candidate_chains"] = data["evidence_chains"]["summary"]["candidate_chains"]
    completion = {"schema_version": 1, "pipeline": "scientific_report", "success": True, "status": "completed",
                  "review_status": "needs_review", "created_at": datetime.now(timezone.utc).isoformat(),
                  "config": {"narrative_mode": narrative_mode, "top_n": top_n, "allow_legacy": allow_legacy},
                  "report_input": manifest.model_dump(), "inputs": list(sources.files.values()), "summary": summary,
                  "figures": figures,
                  "warnings": data["warnings"], "narrative": narrative_metadata,
                  "software": {"python": sys.version.split()[0], "pandas": pd.__version__}, "output_hashes": {}}
    completion["generator_hashes"] = {portable_path(path): file_hash(path) for path in
        (Path(__file__).resolve(), PROJECT_ROOT / "analysis/reporting.py", PROJECT_ROOT / "llm.py")}
    destination.mkdir(parents=True, exist_ok=False)
    stage = destination / f".report-staging-{uuid4().hex}"
    stage.mkdir()
    try:
        for name, table in tables.items():
            table.to_csv(stage / FILENAMES[name], index=False, encoding="utf-8-sig")
        (stage / FILENAMES["scientific_report"]).write_text(markdown, encoding="utf-8")
        (stage / FILENAMES["report_data"]).write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        sources.verify()
        completion["output_hashes"] = {name: file_hash(stage / filename) for name, filename in FILENAMES.items() if name != "report_manifest"}
        (stage / FILENAMES["report_manifest"]).write_text(json.dumps(completion, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        for name, filename in FILENAMES.items():
            safe_replace(stage / filename, destination / filename)  # 完成清单最后发布。
    finally:
        for filename in FILENAMES.values():
            (stage / filename).unlink(missing_ok=True)
        stage.rmdir()
    artifacts = {name: destination / filename for name, filename in FILENAMES.items()}
    artifacts["report_dir"] = destination
    return ReportArtifacts(artifacts, summary, data["warnings"])


def main() -> int:
    parser = argparse.ArgumentParser(description=_t("基于 M05/M06/通路与审核知识生成可追溯科研报告。", "Generate a traceable scientific report from M05/M06, pathway results, and reviewed knowledge."))
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--narrative-mode", choices=["template", "qwen"], default="template")
    parser.add_argument("--top-n", type=int, default=20)
    parser.add_argument("--allow-legacy", action="store_true")
    parser.add_argument("--mechanism-dir")
    parser.add_argument("--evidence-chain-dir")
    args = parser.parse_args()
    try:
        result = run_report_pipeline(args.manifest, args.output_dir, narrative_mode=args.narrative_mode,
                                     top_n=args.top_n, allow_legacy=args.allow_legacy, mechanism_dir=args.mechanism_dir,
                                     evidence_chain_dir=args.evidence_chain_dir)
        payload = {"success": True, "status": result.status, "summary": result.summary,
                   "artifacts": {name: portable_path(path) for name, path in result.artifacts.items()}, "warnings": result.warnings}
    except (ValueError, TypeError, KeyError, OSError, pd.errors.ParserError) as exc:
        print(json.dumps({"success": False, "status": "failed", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    raise SystemExit(main())
