"""校验分析证据并生成科学报告，不重算统计。"""
from __future__ import annotations

from typing import Any, Literal
import hashlib
import json
import math

import pandas as pd
from pydantic import BaseModel, ConfigDict, Field, field_validator
from i18n import t as _t


class ReportModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class StudyContext(ReportModel):
    title: str = Field(min_length=1, max_length=300)
    research_question: str = Field(min_length=1, max_length=2000)
    organism: str = Field(min_length=1, max_length=100)
    sample_type: str = Field(min_length=1, max_length=200)
    design: Literal["independent", "paired", "longitudinal"]
    exposure_context: str = Field(default_factory=lambda: _t("未提供", "Not provided"), max_length=2000)
    disease_context: str = Field(default_factory=lambda: _t("未提供", "Not provided"), max_length=2000)


class ReportAnalysis(ReportModel):
    analysis_id: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]*$")
    ion_mode: Literal["pos", "neg"]
    differential_dir: str = Field(min_length=1)
    pathway_dir: str | None = None


class ReportInput(ReportModel):
    schema_version: Literal[1] = 1
    study: StudyContext
    analyses: list[ReportAnalysis] = Field(min_length=1)
    summary_dir: str | None = None
    knowledge_csv: str | None = None
    mechanism_dir: str | None = None
    evidence_chain_dir: str | None = None

    @field_validator("analyses")
    @classmethod
    def unique_ids(cls, values: list[ReportAnalysis]) -> list[ReportAnalysis]:
        if len({v.analysis_id for v in values}) != len(values):
            raise ValueError(_t("analysis_id 不得重复。", "analysis_id values must be unique."))
        if len({(v.ion_mode, v.differential_dir) for v in values}) != len(values):
            raise ValueError(_t("同一模式的 M06 目录不得重复。", "An M06 directory cannot be listed twice for the same ion mode."))
        return values


EVIDENCE_COLUMNS = ["evidence_id", "kind", "analysis_id", "ion_mode", "comparison",
                    "entity_id", "name", "significant", "p_value", "fdr", "log2fc",
                    "annotation_basis", "quality_flags", "source_file", "row_key", "source_sha256"]
KNOWLEDGE_COLUMNS = ["knowledge_id", "analysis_id", "entity_type", "entity_id", "organism",
                     "sample_type", "source_id", "source_locator", "evidence_text",
                     "review_status", "reviewer", "reviewed_at"]
def get_boundaries() -> list[str]:
    return [
        _t(
            "P/FDR 保留 feature 统计单位；未计算代谢物层面或跨比较联合 FDR。",
            "P/FDR values remain at the feature level; metabolite-level or cross-comparison combined FDR was not computed.",
        ),
        _t(
            "不同模式、比较和共享通路分别呈现；重叠信号不计为独立机制验证。",
            "Ion modes, comparisons, and shared pathways are presented separately; overlapping signals are not independent mechanistic validation.",
        ),
        _t(
            "ORA 富集和 impact 不证明通路激活、抑制、代谢通量变化或暴露因果关系。",
            "ORA enrichment and impact do not prove pathway activation, inhibition, metabolic flux change, or exposure causality.",
        ),
        _t(
            "整体时间检验只说明时间效应，不能替代两两比较或推断升降方向。",
            "An overall temporal test only indicates a time effect; it cannot replace pairwise comparisons or infer direction.",
        ),
        _t(
            "谱库注释、审核映射和候选环境来源不等于标准品确证或实测暴露剂量。",
            "Library annotations, reviewed mappings, and candidate environmental sources do not equal reference-standard confirmation or measured exposure dose.",
        ),
        _t(
            "报告未执行 EIC 人工积分审核；该审核是否完成需另行确认。",
            "Manual EIC integration review was not performed for this report; confirm separately whether it has been completed.",
        ),
    ]


BOUNDARIES = get_boundaries()


def probability(table: pd.DataFrame, column: str) -> pd.Series:
    raw = table[column]
    values = pd.to_numeric(raw, errors="coerce")
    if (raw.notna() & values.isna()).any() or not values.dropna().between(0, 1).all():
        raise ValueError(_t(f"无效概率字段：{column}", f"Invalid probability column: {column}"))
    return values


def boolean(values: pd.Series, label: str) -> pd.Series:
    text = values.astype("string").str.lower()
    if not text.isin(["true", "false", "1", "0"]).all():
        raise ValueError(_t(f"无效布尔字段：{label}", f"Invalid boolean field: {label}"))
    return text.map({"true": True, "false": False, "1": True, "0": False}).astype(bool)


def require_columns(table: pd.DataFrame, columns: list[str], label: str) -> None:
    if not set(columns).issubset(table):
        raise ValueError(_t(f"{label} 缺少字段：{sorted(set(columns) - set(table))}", f"{label} is missing columns: {sorted(set(columns) - set(table))}"))


def comparison_label(report: dict[str, Any]) -> str:
    comparison = report.get("comparison", {})
    if report.get("analysis_design") == "repeated_measures":
        groups = comparison.get("groups")
        if not isinstance(groups, list) or len(groups) != 3 or len(set(groups)) != 3:
            raise ValueError(_t("整体检验缺少三个不同的有序 groups。", "The overall test is missing three distinct ordered groups."))
        return "overall"
    reference, target = comparison.get("reference_group"), comparison.get("target_group")
    if not isinstance(reference, str) or not isinstance(target, str) or not reference or not target or reference == target:
        raise ValueError(_t("两组比较缺少有效的 reference_group/target_group。", "The two-group comparison is missing a valid reference_group/target_group."))
    return f"{target}_vs_{reference}"


def validate_differential(table: pd.DataFrame, report: dict[str, Any], design: str) -> str:
    if report.get("success") is not True or report.get("pipeline") != "differential_analysis" or report.get("is_mock") is True:
        raise ValueError(_t("需要成功且非 mock 的 M06 报告。", "A successful, non-mock M06 report is required."))
    if report.get("schema_version", 1) not in {1, 2}:
        raise ValueError(_t("不支持此 M06 schema_version。", "Unsupported M06 schema_version."))
    for key in ("comparison", "summary", "thresholds", "inputs", "output_hashes", "input_provenance"):
        if key in report and not isinstance(report[key], dict):
            raise ValueError(_t(f"M06 {key} 必须是对象。", f"M06 {key} must be an object."))
    source_design = report.get("analysis_design")
    allowed = {"independent": {"independent"}, "paired": {"paired"},
               "longitudinal": {"paired", "repeated_measures"}}[design]
    if source_design not in allowed:
        raise ValueError(_t("研究设计与 M06 不一致。", "Study design does not match the M06 report."))
    require_columns(table, ["feature_id", "p_value", "fdr_bh", "significant", "test_status"], "M06")
    if table.feature_id.isna().any() or table.feature_id.eq("").any() or table.feature_id.duplicated().any():
        raise ValueError(_t("M06 feature_id 必须非空且唯一。", "M06 feature_id values must be non-empty and unique."))
    for key in ("p_value", "fdr_bh"):
        table[key] = probability(table, key)
    table["significant"] = boolean(table.significant, "significant")
    threshold = report.get("thresholds", {}).get("fdr")
    if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not 0 < threshold <= 1:
        raise ValueError(_t("M06 FDR 阈值无效。", "Invalid M06 FDR threshold."))
    expected = table.fdr_bh.le(threshold) & table.p_value.notna()
    if source_design != "repeated_measures":
        require_columns(table, ["log2fc"], _t("两组 M06", "two-group M06"))
        raw = table.log2fc
        table["log2fc"] = pd.to_numeric(raw, errors="coerce")
        if (raw.notna() & table.log2fc.isna()).any() or table.log2fc.dropna().map(lambda x: not math.isfinite(x)).any():
            raise ValueError(_t("M06 log2fc 无效。", "Invalid M06 log2fc values."))
        cutoff = report.get("thresholds", {}).get("absolute_log2fc")
        if isinstance(cutoff, bool) or not isinstance(cutoff, (int, float)) or not math.isfinite(cutoff) or cutoff < 0:
            raise ValueError(_t("M06 效应阈值无效。", "Invalid M06 effect-size threshold."))
        expected &= table.log2fc.abs().ge(cutoff)
    elif "log2fc" in table and table.log2fc.notna().any():
        raise ValueError(_t("整体检验不得含方向性 log2fc。", "An overall test must not include directional log2fc values."))
    if not table.significant.eq(expected).all():
        raise ValueError(_t("M06 显著标记与源阈值不一致。", "M06 significance flags do not match the source thresholds."))
    summary = report.get("summary", {})
    if summary.get("input_features") != len(table) or summary.get("significant_features") != int(expected.sum()):
        raise ValueError(_t("M06 需要完整结果，特征数或显著数与报告不一致。", "M06 requires complete results; feature or significant counts do not match the report."))
    if "valid_tests" in summary and summary["valid_tests"] != int(table.p_value.notna().sum()):
        raise ValueError(_t("M06 有效检验数不一致。", "M06 valid test count does not match."))
    return comparison_label(report)


def evidence_id(analysis_id: str, kind: str, entity_id: str, source_hash: str) -> str:
    value = json.dumps([analysis_id, kind, entity_id, source_hash], ensure_ascii=False)
    return "E" + hashlib.sha256(value.encode("utf-8")).hexdigest()[:20]


def data_evidence(table: pd.DataFrame, entry: ReportAnalysis, comparison: str, kind: str,
                  source_file: str, source_hash: str) -> pd.DataFrame:
    key, name, fdr = ("feature_id", "Metabolite name", "fdr_bh") if kind == "feature" else ("pathway_id", "pathway_name", "pathway_fdr_bh")
    frame = pd.DataFrame({"entity_id": table[key].astype(str), "significant": table.significant,
                          "p_value": table.p_value, "fdr": table[fdr]})
    frame["name"] = table[name].fillna("Unknown") if name in table else "Unknown"
    for col in ("log2fc", "annotation_basis", "quality_flags"):
        frame[col] = table[col] if col in table else (float("nan") if col == "log2fc" else _t("未提供", "Not provided"))
    frame["evidence_id"] = frame.entity_id.map(lambda v: evidence_id(entry.analysis_id, kind, v, source_hash))
    frame["kind"], frame["analysis_id"], frame["ion_mode"] = kind, entry.analysis_id, entry.ion_mode
    frame["comparison"], frame["source_file"], frame["source_sha256"] = comparison, source_file, source_hash
    frame["row_key"] = key + "=" + frame.entity_id
    return frame[EVIDENCE_COLUMNS]


def validate_knowledge(table: pd.DataFrame, evidence: pd.DataFrame, study: StudyContext) -> pd.DataFrame:
    require_columns(table, KNOWLEDGE_COLUMNS, "knowledge CSV")
    table = table[KNOWLEDGE_COLUMNS].copy()
    if table.isna().any().any() or table.apply(lambda col: col.astype(str).str.strip().eq("").any()).any():
        raise ValueError(_t("知识证据字段不得为空。", "Knowledge evidence fields must not be empty."))
    if table.knowledge_id.duplicated().any() or not table.knowledge_id.str.fullmatch(r"K[A-Za-z0-9_-]+").all():
        raise ValueError(_t("knowledge_id 必须以 K 开头且唯一。", "knowledge_id must start with K and be unique."))
    if not table.review_status.eq("approved").all():
        raise ValueError(_t("知识证据必须已人工审核 approved。", "Knowledge evidence must be manually reviewed and marked approved."))
    if not table.organism.eq(study.organism).all() or not table.sample_type.eq(study.sample_type).all():
        raise ValueError(_t("知识证据的物种/样本类型与研究不一致。", "Knowledge evidence organism/sample type does not match the study."))
    if pd.to_datetime(table.reviewed_at, errors="coerce", utc=True).isna().any():
        raise ValueError(_t("知识证据 reviewed_at 必须为有效日期。", "Knowledge evidence reviewed_at must be a valid date."))
    linked = table.merge(evidence[["analysis_id", "kind", "entity_id", "evidence_id", "significant"]],
                         left_on=["analysis_id", "entity_type", "entity_id"],
                         right_on=["analysis_id", "kind", "entity_id"], how="left", validate="many_to_one")
    if linked.evidence_id.isna().any():
        raise ValueError(_t("知识证据引用了不存在的分析/实体。", "Knowledge evidence references a missing analysis or entity."))
    return linked.drop(columns="kind").rename(columns={"evidence_id": "data_evidence_id"})


def records(table: pd.DataFrame) -> list[dict[str, Any]]:
    """用 pandas 处理 NA/NumPy 类型，确保 JSON 不含 NaN/Infinity。"""
    return json.loads(table.to_json(orient="records", force_ascii=False, double_precision=15))


def _escape_md_inline(value: Any) -> str:
    return str(value).replace("\r", "").replace("<", "&lt;").replace(">", "&gt;")


def text_prose(value: Any) -> str:
    if value is None or (not isinstance(value, (dict, list)) and pd.isna(value)):
        return "—"
    if isinstance(value, float):
        value = f"{value:.6g}"
    return _escape_md_inline(value)


def text_cell(value: Any) -> str:
    if value is None or (not isinstance(value, (dict, list)) and pd.isna(value)):
        return "—"
    if isinstance(value, float):
        value = f"{value:.6g}"
    return _escape_md_inline(value).replace("|", r"\|").replace("\n", "<br>")


def _markdown_figure_lines(figures: list[dict[str, Any]]) -> list[str]:
    lines: list[str] = []
    for fig in figures:
        path = str(fig.get("path") or "").strip().replace("\\", "/")
        if not path:
            continue
        alt = str(fig.get("title") or path).replace("[", "").replace("]", "").replace("\n", " ").strip()
        caption = str(fig.get("caption") or alt).replace('"', r'\"').replace("\n", " ").strip()
        lines += [f'![{alt}]({path} "{caption}")', ""]
    return lines


def _column_labels() -> dict[str, str]:
    return {
        "analysis_id": _t("分析", "Analysis"),
        "ion_mode": _t("模式", "Mode"),
        "comparison": _t("比较", "Comparison"),
        "design": _t("设计", "Design"),
        "input_features": _t("输入特征数", "Input features"),
        "significant_features": _t("显著特征数", "Significant features"),
        "quantification_type": _t("定量类型", "Quantification type"),
        "area_type": _t("面积口径", "Area type"),
        "evidence_id": _t("证据 ID", "Evidence ID"),
        "entity_id": _t("实体 ID", "Entity ID"),
        "name": _t("候选名称", "Candidate name"),
        "p_value": "P",
        "fdr": _t("源 FDR", "Source FDR"),
        "log2fc": "log2FC",
        "annotation_basis": _t("鉴定依据", "Annotation basis"),
        "quality_flags": _t("质量标记", "Quality flags"),
        "pathway_id": _t("通路 ID", "Pathway ID"),
        "pathway_name": _t("通路名称", "Pathway name"),
        "hits": _t("命中数", "Hits"),
        "pathway_size": _t("背景内通路大小", "Pathway size in background"),
        "background_size": _t("背景数", "Background size"),
        "query_size": _t("查询数", "Query size"),
        "pathway_fdr_bh": _t("通路 FDR", "Pathway FDR"),
        "impact": "Impact",
        "knowledge_id": _t("知识 ID", "Knowledge ID"),
        "data_evidence_id": _t("数据证据 ID", "Data evidence ID"),
        "source_id": _t("来源标识", "Source ID"),
        "source_locator": _t("来源定位", "Source locator"),
        "evidence_text": _t("证据摘要", "Evidence text"),
        "reviewer": _t("审核人", "Reviewer"),
        "reviewed_at": _t("审核时间", "Reviewed at"),
        "item": _t("项目", "Item"),
        "value": _t("记录值", "Value"),
        "group": _t("组别", "Group"),
        "measurement_count": _t("测定数", "Measurements"),
        "identity_id": _t("审核身份 ID", "Identity ID"),
        "identity_label": _t("审核身份名称", "Identity label"),
        "identity_ready": _t("身份审核可用", "Identity ready"),
        "anchor_eligible": _t("可作支持锚点", "Anchor eligible"),
        "mechanism_id": _t("机制分组", "Mechanism group"),
        "reason": _t("限制标记", "Reason"),
        "detail": _t("说明", "Detail"),
    }


def markdown_table(table: pd.DataFrame, columns: list[str], limit: int | None = None) -> str:
    selected = table.reindex(columns=columns)
    if limit is not None:
        selected = selected.head(limit)
    if selected.empty:
        return _t("无符合条件的记录。", "No matching records.")
    labels = _column_labels()
    lines = ["| " + " | ".join(labels.get(col, col) for col in columns) + " |", "| " + " | ".join(["---"] * len(columns)) + " |"]
    lines.extend("| " + " | ".join(text_cell(v) for v in row) + " |" for row in selected.itertuples(index=False, name=None))
    return "\n".join(lines)


def field_table(values: dict[str, Any], labels: dict[str, str]) -> str:
    rows = [{"item": label, "value": values.get(key, _t("未记录", "Not recorded"))} for key, label in labels.items()]
    return markdown_table(pd.DataFrame(rows), ["item", "value"])


def _localize_sentinel(value: Any) -> Any:
    if value in {"未提供", "Not provided"}:
        return _t("未提供", "Not provided")
    if value in {"未记录", "Not recorded"}:
        return _t("未记录", "Not recorded")
    return value


def _context_value(value: Any) -> Any:
    return _localize_sentinel(value)


def render_report(data: dict[str, Any], tables: dict[str, pd.DataFrame], top_n: int) -> str:
    study = data["study"]
    design_labels = {
        "independent": _t("独立组", "independent groups"),
        "paired": _t("配对", "paired"),
        "longitudinal": _t("纵向", "longitudinal"),
    }
    lines = [
        f"# {text_prose(study['title'])}", "",
        _t("状态：科学报告草稿，待研究者审核。", "Status: scientific report draft pending researcher review."), "",
        _t(f"生成时间（UTC）：{text_prose(data['created_at'])}", f"Generated at (UTC): {text_prose(data['created_at'])}"), "",
        _t("## 摘要", "## Summary"), "",
        _t(
            f"本报告整理 {len(data['analyses'])} 项独立呈现的分析及 {len(data['pathways'])} 项正式通路结果，数值均沿用上游结果。",
            f"This report compiles {len(data['analyses'])} independently presented analyses and {len(data['pathways'])} formal pathway results; all numeric values come from upstream results.",
        ), "",
    ]
    for item in records(tables["analysis_overview"]):
        lines += [
            _t(
                f"- {text_prose(item['analysis_id'])}：{item['input_features']} 个输入特征，{item['significant_features']} 个达到源统计阈值。",
                f"- {text_prose(item['analysis_id'])}: {item['input_features']} input features, {item['significant_features']} meeting the source statistical thresholds.",
            )
        ]
    lines += [
        "",
        _t(
            "本研究数据支持的观察与待验证解释分开呈现；本报告未建立暴露、通路或疾病之间的因果链。",
            "Observations supported by study data are separated from interpretations awaiting validation; this report does not establish causal links between exposure, pathways, and disease.",
        ),
        "",
        _t("## 研究问题与背景", "## Research Question and Background"), "", text_prose(study["research_question"]), "",
        _t(
            f"物种：{text_prose(study['organism'])}；样本类型：{text_prose(study['sample_type'])}；研究设计：{design_labels[study['design']]}。",
            f"Organism: {text_prose(study['organism'])}; sample type: {text_prose(study['sample_type'])}; study design: {design_labels[study['design']]}.",
        ), "",
        _t(
            f"用户提供的暴露背景：{text_prose(_context_value(study['exposure_context']))}。",
            f"Exposure context provided by the user: {text_prose(_context_value(study['exposure_context']))}.",
        ), "",
        _t(
            f"用户提供的疾病背景：{text_prose(_context_value(study['disease_context']))}。",
            f"Disease context provided by the user: {text_prose(_context_value(study['disease_context']))}.",
        ), "",
        _t(
            "背景为输入描述，本报告不据此判定实测暴露、疾病诊断或因果关系。",
            "Background statements are inputs only; this report does not infer measured exposure, disease diagnosis, or causality from them.",
        ), "",
        _t("## 分析概览", "## Analysis Overview"), "",
        markdown_table(
            tables["analysis_overview"],
            ["analysis_id", "ion_mode", "comparison", "design", "input_features", "significant_features", "quantification_type", "area_type"],
        ), "",
        _t(
            "各分析分别统计；不汇总为独立或已确证代谢物总数。",
            "Each analysis is counted separately; counts are not summed into a total of independent or confirmed metabolites.",
        ), "",
    ]
    if data["summary"]:
        lines += [
            _t("## 代谢物候选证据汇总", "## Metabolite Candidate Evidence Summary"), "",
            field_table(
                data["summary"].get("summary") or {},
                {
                    "input_features": _t("输入特征数", "Input features"),
                    "candidate_groups": _t("候选归组数", "Candidate groups"),
                    "representative_features": _t("代表特征数", "Representative features"),
                    "named_candidate_groups": _t("有名称候选组数", "Named candidate groups"),
                    "excluded_by_review_features": _t("审核排除特征数", "Features excluded by review"),
                },
            ), "",
            _t(
                "候选归组和代表特征沿用审核结果；候选数量不等于标准品确证代谢物数量。",
                "Candidate groups and representative features follow reviewed results; candidate counts do not equal reference-standard confirmed metabolites.",
            ), "",
        ]
    lines += [_t("## 方法与样本", "## Methods and Samples"), ""]
    for analysis in data["analyses"]:
        comparison = analysis["comparison_definition"]
        if analysis["design"] == "repeated_measures":
            definition = _t(
                "整体时间检验，时间点顺序：" + " → ".join(comparison["groups"]),
                "Overall temporal test; time-point order: " + " → ".join(comparison["groups"]),
            )
        else:
            definition = _t(
                f"目标组 {comparison['target_group']} 相对于参照组 {comparison['reference_group']}",
                f"Target group {comparison['target_group']} relative to reference group {comparison['reference_group']}",
            )
        lines += [
            f"### {analysis['analysis_id']}", "",
            text_prose(definition) + _t("。", "."), "",
            markdown_table(
                pd.DataFrame([{"group": group, "measurement_count": count} for group, count in analysis["sample_counts"].items()]),
                ["group", "measurement_count"],
            ), "",
            _t(
                "上表沿用源报告的组别测定计数；配对/整体分析的测定数不等同于独立人员数。",
                "The table above reuses per-group measurement counts from the source report; measurement counts in paired/overall analyses do not equal independent subject counts.",
            ), "",
            field_table(
                analysis["summary"],
                {
                    "valid_tests": _t("有效特征检验数", "Valid feature tests"),
                    "matched_pairs": _t("匹配配对数（如适用）", "Matched pairs (if applicable)"),
                    "complete_subjects": _t("完整访视人员数（如适用）", "Complete-visit subjects (if applicable)"),
                    "minimum_feature_pairs": _t("逐特征最少有效配对数", "Minimum valid pairs per feature"),
                    "minimum_feature_subjects": _t("逐特征最少有效人员数", "Minimum valid subjects per feature"),
                },
            ), "",
            _t("统计方法与预设阈值：", "Statistical methods and preset thresholds:"), "",
            field_table(
                analysis["statistics"],
                {
                    "test": _t("检验方法", "Test method"),
                    "alternative": _t("检验方向", "Alternative hypothesis"),
                    "multiple_testing": _t("多重检验校正", "Multiple-testing correction"),
                    "fdr_scope": _t("源 FDR 范围", "Source FDR scope"),
                    "effect_size": _t("效应量定义", "Effect-size definition"),
                    "confidence_level": _t("置信水平", "Confidence level"),
                    "sphericity_correction": _t("球形性校正（如适用）", "Sphericity correction (if applicable)"),
                },
            ), "",
            field_table(
                analysis["thresholds"],
                {
                    "fdr": _t("FDR 阈值", "FDR threshold"),
                    "absolute_log2fc": _t("绝对 log2FC 阈值（两组比较）", "Absolute log2FC threshold (two-group comparisons)"),
                    "fold_change": _t("倍数阈值（两组比较）", "Fold-change threshold (two-group comparisons)"),
                    "minimum_pairs_per_feature": _t("最低配对数（如适用）", "Minimum pairs (if applicable)"),
                    "minimum_subjects_per_feature": _t("最低人员数（如适用）", "Minimum subjects (if applicable)"),
                },
            ), "",
            _t("预处理和定量来源：", "Preprocessing and quantification provenance:"), "",
            field_table(
                analysis["input_provenance"],
                {
                    "quantification_type": _t("定量类型", "Quantification type"),
                    "area_type": _t("面积口径", "Area type"),
                    "area_unit": _t("面积单位", "Area unit"),
                    "data_scale": _t("分析尺度", "Analysis scale"),
                    "normalization": _t("归一化", "Normalization"),
                    "imputation": _t("缺失值处理", "Missing-value handling"),
                    "replicate_aggregation": _t("重复聚合", "Replicate aggregation"),
                    "drift_correction": _t("漂移校正", "Drift correction"),
                    "qc_quality_status": _t("源 QC 完整性状态", "Source QC completeness status"),
                },
            ), "",
            _t(
                "批次、进样顺序、配对及其他设计限制见下文逐项列出的源警告；完整诊断记录见结构化 JSON。",
                "Batch, injection order, pairing, and other design limitations are listed in the source warnings below; full diagnostics are in the structured JSON.",
            ), "",
        ]
        if analysis.get("figures"):
            lines += _markdown_figure_lines(analysis["figures"])
    lines += [
        _t("## 差异特征结果", "## Differential Feature Results"), "",
        _t(
            f"各分析分别按源 FDR、P、feature ID 排序，正文最多显示 {top_n} 项显著特征；完整结果见 differential_findings.csv。",
            f"Each analysis is sorted by source FDR, P, and feature ID; the body shows at most {top_n} significant features. See differential_findings.csv for complete results.",
        ), "",
    ]
    for analysis in data["analyses"]:
        aid = analysis["analysis_id"]
        frame = tables["evidence"].loc[lambda t: t.analysis_id.eq(aid) & t.kind.eq("feature") & t.significant]
        frame = frame.sort_values(["fdr", "p_value", "entity_id"], kind="stable")
        direction = (
            _t("整体时间效应；不提供两组升降方向。", "Overall temporal effect; no two-group direction is provided.")
            if analysis["design"] == "repeated_measures"
            else _t(
                "log2FC 的正值表示目标组高于参照组，负值表示低于参照组。",
                "A positive log2FC means the target group is higher than the reference group; a negative value means lower.",
            )
        )
        lines += [
            f"### {aid}", "", direction, "",
            markdown_table(
                frame,
                ["evidence_id", "entity_id", "name", "p_value", "fdr", "log2fc", "annotation_basis", "quality_flags"],
                top_n,
            ), "",
        ]
    lines += [
        _t("## 通路富集", "## Pathway Enrichment"), "",
        _t(
            "仅呈现完成并通过来源核验的 ORA。各比较保留各自背景和全通路族 FDR。",
            "Only completed, source-verified ORA results are shown. Each comparison keeps its own background and full-pathway-family FDR.",
        ), "",
    ]
    if not data["pathways"]:
        lines += [_t("未提供正式完成的通路结果；本报告未进行通路层面解释。", "No formally completed pathway results were provided; this report makes no pathway-level interpretation."), ""]
    for item in data["pathways"]:
        aid = item["analysis_id"]
        lines += [
            f"### {aid}", "",
            _t(
                f"后端：{text_prose(item['backend'])}；物种：{text_prose(item['organism'])}；状态：{text_prose(item['status'])}。",
                f"Backend: {text_prose(item['backend'])}; organism: {text_prose(item['organism'])}; status: {text_prose(item['status'])}.",
            ), "",
            field_table(
                item["summary"],
                {
                    "background_size": _t("有效背景化合物数", "Valid background compounds"),
                    "query_size": _t("有效查询化合物数", "Valid query compounds"),
                    "tested_pathways": _t("实际检验通路数", "Tested pathways"),
                    "significant_pathways": _t("显著通路数", "Significant pathways"),
                },
            ), "",
        ]
        tested_table = tables["pathway_findings"].loc[lambda t: t.analysis_id.eq(aid)]
        sig_table = tested_table.loc[lambda t: t.significant].sort_values(["pathway_fdr_bh", "pathway_id"])
        pathway_cols = ["pathway_id", "pathway_name", "hits", "pathway_size", "background_size", "query_size", "p_value", "pathway_fdr_bh", "impact"]
        if not sig_table.empty or tested_table.empty:
            lines += [
                _t(
                    "显著通路正文摘录（完整通路族见附表，固定库快照与来源哈希见运行记录）：",
                    "Excerpt of significant pathways (full pathway family in the appendix; fixed-library snapshot and source hash in the run record):",
                ), "",
                markdown_table(sig_table, pathway_cols, top_n), "",
            ]
        else:
            nom_table = tested_table.sort_values(["p_value", "pathway_fdr_bh", "pathway_id"], kind="stable")
            lines += [
                _t(
                    f"无通路达到预设 FDR 显著性阈值；下表列示按名义 P 值排序的前 {top_n} 条受检通路（仅供探索性核查，不构成富集显著证据；完整通路族见附表）：",
                    f"No pathway met the preset FDR significance threshold; the table shows the top {top_n} tested pathways by nominal P value (exploratory only, not evidence of significant enrichment; full pathway family in the appendix):",
                ), "",
                markdown_table(nom_table, pathway_cols, top_n), "",
            ]
    extra_figures = [fig for fig in data.get("figures", []) if fig.get("section") != "qc"]
    if extra_figures:
        lines += [
            _t("## 可视化图表", "## Visualizations"), "",
            _t(
                "以下图表直接引用项目输出目录中的真实图像文件，本地 Markdown 阅读器与工作台预览均按相对路径同步呈现。",
                "The figures below reference real image files in the project output directory and render through relative paths in local Markdown readers and the workbench preview.",
            ), "",
        ]
        lines += _markdown_figure_lines(extra_figures)
    lines += [
        _t("## 生物学解释与机制假说", "## Biological Interpretation and Mechanistic Hypotheses"), "",
        _t(
            "数据观察、外部知识和模型假说分开保存；以下内容不代表已证明的机制。",
            "Data observations, external knowledge, and model hypotheses are stored separately; the content below does not represent proven mechanisms.",
        ), "",
    ]
    if data.get("evidence_chains"):
        lines += [
            _t(
                f"已导入 {data['evidence_chains']['summary']['candidate_chains']} 条待审核候选证据链；路径、数据关联、冲突和验证建议见下文候选证据链节。",
                f"Imported {data['evidence_chains']['summary']['candidate_chains']} candidate evidence chains awaiting review; paths, data links, conflicts, and validation suggestions appear in the candidate evidence-chain section below.",
            ), ""
        ]
    elif not data["claims"]:
        lines += [
            (
                _t(
                    "机制模块本次未生成合格假说；已保留候选、身份审核和证据缺口，请先解决这些限制。",
                    "The mechanism module did not generate a qualifying hypothesis in this run; candidates, identity review, and evidence gaps were retained. Resolve these limitations first.",
                )
                if data.get("mechanism")
                else _t(
                    "未生成新的机制假说。请补充与当前物种、样本和实体匹配的已审核知识证据；随后可显式启用 Qwen 草稿生成。",
                    "No new mechanistic hypothesis was generated. Add reviewed knowledge evidence matching the current organism, samples, and entities; Qwen draft generation can then be explicitly enabled.",
                )
            ), ""
        ]
    for claim in data["claims"]:
        lines += [
            f"### {text_prose(claim['claim_id'])}：{text_prose(claim['title'])}", "",
            _t("类型：待验证假说；状态：待人工审核。", "Type: hypothesis to be validated; status: pending manual review."), "",
            text_prose(claim["interpretation"]), "",
            _t("证据 ID：", "Evidence IDs: ") + ", ".join(claim["evidence_ids"]), "",
            _t("替代解释与局限：", "Alternative explanations and limitations: ") + text_prose(_t("；", "; ").join(claim["limitations"])), "",
            _t("建议验证：", "Suggested validation: ") + text_prose(_t("；", "; ").join(claim["validation_suggestions"])), "",
        ]
        if "alternative_explanations" in claim:
            lines += [
                _t("替代解释：", "Alternative explanations: ") + text_prose(_t("；", "; ").join(claim["alternative_explanations"])), "",
                _t("验证预测（尚未验证）：", "Validation predictions (not yet validated): ") + text_prose(claim["validation_prediction"]), "",
                _t("缺失环节：", "Missing links: ") + text_prose(_t("；", "; ").join(claim["evidence_gaps"])), "",
                _t("冲突证据 ID：", "Contradicting evidence IDs: ")
                + (", ".join(claim["contradicting_evidence_ids"]) or _t("当前输入中未列出；不等于不存在反对证据。", "Not listed in current inputs; this does not mean contradicting evidence does not exist.")), "",
                _t("证据维度（人工声明的来源组不代表已证实独立）：", "Evidence dimensions (manually declared source groups do not prove independence):"), "",
                field_table(
                    claim["evidence_dimensions"],
                    {
                        "supporting_identities": _t("支持的唯一身份数", "Supporting unique identities"),
                        "declared_support_source_groups": _t("声明的支持来源组数", "Declared supporting source groups"),
                        "contradicting_source_groups": _t("反对来源组数", "Contradicting source groups"),
                        "uncertain_relations": _t("不确定关系数", "Uncertain relations"),
                        "exploratory": _t("是否探索性", "Exploratory"),
                    },
                ), "",
            ]
    if data.get("mechanism"):
        lines += [
            _t("### 机制实体身份审核", "### Mechanism Entity Identity Review"), "",
            _t(
                "以下为审核表声明及程序资格检查，不代表软件独立完成了化合物确证。",
                "The following are review-table declarations and programmatic eligibility checks; they do not mean the software independently confirmed compound identities.",
            ), "",
            markdown_table(
                pd.DataFrame(data["mechanism"]["identity_audit"]),
                ["analysis_id", "entity_id", "identity_id", "identity_label", "identity_ready", "anchor_eligible"],
                top_n,
            ), "",
            _t("### 机制证据缺口与未选候选", "### Mechanism Evidence Gaps and Unselected Candidates"), "",
            _t(
                "完整候选、关系和身份审核见机制目录及 report_data.json；下表正文最多展示预设条数。",
                "Full candidates, relations, and identity reviews are in the mechanism directory and report_data.json; the table shows at most the preset number of rows.",
            ), "",
            markdown_table(
                pd.DataFrame(data["mechanism"]["evidence_gaps"]),
                ["analysis_id", "mechanism_id", "entity_id", "knowledge_id", "reason", "detail"],
                top_n,
            ), "",
        ]
    lines += [
        _t("## 已审核知识来源", "## Reviewed Knowledge Sources"), "",
        _t(
            "审核声明来自输入表；软件检查引用和上下文，不独立证明文献内容真实或适用。",
            "Review declarations come from input tables; the software checks references and context but does not independently prove literature content is true or applicable.",
        ), "",
        markdown_table(
            tables["knowledge_evidence"],
            ["knowledge_id", "data_evidence_id", "source_id", "source_locator", "evidence_text", "reviewer", "reviewed_at"],
        ), "",
        _t("## 局限性与证据缺口", "## Limitations and Evidence Gaps"), "",
    ]
    lines += [f"- {text_prose(w)}" for w in data["warnings"]]
    lines += [
        "", _t("## 下一步验证", "## Next Validation Steps"), "",
        _t(
            "- 审核关键差异特征的 EIC、积分边界、补峰、检出和插补证据。",
            "- Review EIC, integration boundaries, gap filling, detection, and imputation evidence for key differential features.",
        ),
        _t(
            "- 用适用的标准品或靶向方法核实关键候选身份与相对丰度变化。",
            "- Confirm key candidate identities and relative abundance changes with applicable reference standards or targeted methods.",
        ),
        _t(
            "- 根据证据缺口设计可区分替代解释的验证；未提供暴露/疾病证据时先补充背景及相应测量。",
            "- Design validation that distinguishes alternative explanations based on evidence gaps; when exposure/disease evidence is absent, first add context and corresponding measurements.",
        ), "",
        _t("## 产物与可追溯性", "## Artifacts and Traceability"), "",
        _t(
            "数值来自上游完整结果，未重新计算统计检验。输入与输出哈希见 report_manifest.json；",
            "Numeric values come from complete upstream results; statistical tests were not recomputed. Input and output hashes are in report_manifest.json;",
        ),
        _t(
            "所有特征和通路证据见 evidence.csv；解释到证据的关系见 claim_evidence_map.csv。",
            "All feature and pathway evidence is in evidence.csv; interpretation-to-evidence links are in claim_evidence_map.csv.",
        ),
        _t(
            "模型生成配置和提示词版本见 report_data.json。正文仅为完整附表的确定性摘录。",
            "Model generation configuration and prompt versions are in report_data.json. The body is a deterministic excerpt of the complete appendix tables.",
        ), "",
    ]
    return "\n".join(lines)
