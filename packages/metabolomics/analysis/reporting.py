"""校验分析证据并生成科学报告，不重算统计。"""
from __future__ import annotations

from typing import Any, Literal
import hashlib
import json
import math

import pandas as pd
from pydantic import BaseModel, ConfigDict, Field, field_validator


class ReportModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class StudyContext(ReportModel):
    title: str = Field(min_length=1, max_length=300)
    research_question: str = Field(min_length=1, max_length=2000)
    organism: str = Field(min_length=1, max_length=100)
    sample_type: str = Field(min_length=1, max_length=200)
    design: Literal["independent", "paired", "longitudinal"]
    exposure_context: str = Field(default="未提供", max_length=2000)
    disease_context: str = Field(default="未提供", max_length=2000)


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
            raise ValueError("analysis_id 不得重复。")
        if len({(v.ion_mode, v.differential_dir) for v in values}) != len(values):
            raise ValueError("同一模式的 M06 目录不得重复。")
        return values


EVIDENCE_COLUMNS = ["evidence_id", "kind", "analysis_id", "ion_mode", "comparison",
                    "entity_id", "name", "significant", "p_value", "fdr", "log2fc",
                    "annotation_basis", "quality_flags", "source_file", "row_key", "source_sha256"]
KNOWLEDGE_COLUMNS = ["knowledge_id", "analysis_id", "entity_type", "entity_id", "organism",
                     "sample_type", "source_id", "source_locator", "evidence_text",
                     "review_status", "reviewer", "reviewed_at"]
BOUNDARIES = [
    "P/FDR 保留 feature 统计单位；未计算代谢物层面或跨比较联合 FDR。",
    "不同模式、比较和共享通路分别呈现；重叠信号不计为独立机制验证。",
    "ORA 富集和 impact 不证明通路激活、抑制、代谢通量变化或暴露因果关系。",
    "整体时间检验只说明时间效应，不能替代两两比较或推断升降方向。",
    "谱库注释、审核映射和候选环境来源不等于标准品确证或实测暴露剂量。",
    "报告未执行 EIC 人工积分审核；该审核是否完成需另行确认。",
]


def probability(table: pd.DataFrame, column: str) -> pd.Series:
    raw = table[column]
    values = pd.to_numeric(raw, errors="coerce")
    if (raw.notna() & values.isna()).any() or not values.dropna().between(0, 1).all():
        raise ValueError(f"无效概率字段：{column}")
    return values


def boolean(values: pd.Series, label: str) -> pd.Series:
    text = values.astype("string").str.lower()
    if not text.isin(["true", "false", "1", "0"]).all():
        raise ValueError(f"无效布尔字段：{label}")
    return text.map({"true": True, "false": False, "1": True, "0": False}).astype(bool)


def require_columns(table: pd.DataFrame, columns: list[str], label: str) -> None:
    if not set(columns).issubset(table):
        raise ValueError(f"{label} 缺少字段：{sorted(set(columns) - set(table))}")


def comparison_label(report: dict[str, Any]) -> str:
    comparison = report.get("comparison", {})
    if report.get("analysis_design") == "repeated_measures":
        groups = comparison.get("groups")
        if not isinstance(groups, list) or len(groups) != 3 or len(set(groups)) != 3:
            raise ValueError("整体检验缺少三个不同的有序 groups。")
        return "overall"
    reference, target = comparison.get("reference_group"), comparison.get("target_group")
    if not isinstance(reference, str) or not isinstance(target, str) or not reference or not target or reference == target:
        raise ValueError("两组比较缺少有效的 reference_group/target_group。")
    return f"{target}_vs_{reference}"


def validate_differential(table: pd.DataFrame, report: dict[str, Any], design: str) -> str:
    if report.get("success") is not True or report.get("pipeline") != "differential_analysis" or report.get("is_mock") is True:
        raise ValueError("需要成功且非 mock 的 M06 报告。")
    if report.get("schema_version", 1) not in {1, 2}:
        raise ValueError("不支持此 M06 schema_version。")
    for key in ("comparison", "summary", "thresholds", "inputs", "output_hashes", "input_provenance"):
        if key in report and not isinstance(report[key], dict):
            raise ValueError(f"M06 {key} 必须是对象。")
    source_design = report.get("analysis_design")
    allowed = {"independent": {"independent"}, "paired": {"paired"},
               "longitudinal": {"paired", "repeated_measures"}}[design]
    if source_design not in allowed:
        raise ValueError("研究设计与 M06 不一致。")
    require_columns(table, ["feature_id", "p_value", "fdr_bh", "significant", "test_status"], "M06")
    if table.feature_id.isna().any() or table.feature_id.eq("").any() or table.feature_id.duplicated().any():
        raise ValueError("M06 feature_id 必须非空且唯一。")
    for key in ("p_value", "fdr_bh"):
        table[key] = probability(table, key)
    table["significant"] = boolean(table.significant, "significant")
    threshold = report.get("thresholds", {}).get("fdr")
    if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not 0 < threshold <= 1:
        raise ValueError("M06 FDR 阈值无效。")
    expected = table.fdr_bh.le(threshold) & table.p_value.notna()
    if source_design != "repeated_measures":
        require_columns(table, ["log2fc"], "两组 M06")
        raw = table.log2fc
        table["log2fc"] = pd.to_numeric(raw, errors="coerce")
        if (raw.notna() & table.log2fc.isna()).any() or table.log2fc.dropna().map(lambda x: not math.isfinite(x)).any():
            raise ValueError("M06 log2fc 无效。")
        cutoff = report.get("thresholds", {}).get("absolute_log2fc")
        if isinstance(cutoff, bool) or not isinstance(cutoff, (int, float)) or not math.isfinite(cutoff) or cutoff < 0:
            raise ValueError("M06 效应阈值无效。")
        expected &= table.log2fc.abs().ge(cutoff)
    elif "log2fc" in table and table.log2fc.notna().any():
        raise ValueError("整体检验不得含方向性 log2fc。")
    if not table.significant.eq(expected).all():
        raise ValueError("M06 显著标记与源阈值不一致。")
    summary = report.get("summary", {})
    if summary.get("input_features") != len(table) or summary.get("significant_features") != int(expected.sum()):
        raise ValueError("M06 需要完整结果，特征数或显著数与报告不一致。")
    if "valid_tests" in summary and summary["valid_tests"] != int(table.p_value.notna().sum()):
        raise ValueError("M06 有效检验数不一致。")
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
        frame[col] = table[col] if col in table else (float("nan") if col == "log2fc" else "未提供")
    frame["evidence_id"] = frame.entity_id.map(lambda v: evidence_id(entry.analysis_id, kind, v, source_hash))
    frame["kind"], frame["analysis_id"], frame["ion_mode"] = kind, entry.analysis_id, entry.ion_mode
    frame["comparison"], frame["source_file"], frame["source_sha256"] = comparison, source_file, source_hash
    frame["row_key"] = key + "=" + frame.entity_id
    return frame[EVIDENCE_COLUMNS]


def validate_knowledge(table: pd.DataFrame, evidence: pd.DataFrame, study: StudyContext) -> pd.DataFrame:
    require_columns(table, KNOWLEDGE_COLUMNS, "knowledge CSV")
    table = table[KNOWLEDGE_COLUMNS].copy()
    if table.isna().any().any() or table.apply(lambda col: col.astype(str).str.strip().eq("").any()).any():
        raise ValueError("知识证据字段不得为空。")
    if table.knowledge_id.duplicated().any() or not table.knowledge_id.str.fullmatch(r"K[A-Za-z0-9_-]+").all():
        raise ValueError("knowledge_id 必须以 K 开头且唯一。")
    if not table.review_status.eq("approved").all():
        raise ValueError("知识证据必须已人工审核 approved。")
    if not table.organism.eq(study.organism).all() or not table.sample_type.eq(study.sample_type).all():
        raise ValueError("知识证据的物种/样本类型与研究不一致。")
    if pd.to_datetime(table.reviewed_at, errors="coerce", utc=True).isna().any():
        raise ValueError("知识证据 reviewed_at 必须为有效日期。")
    linked = table.merge(evidence[["analysis_id", "kind", "entity_id", "evidence_id", "significant"]],
                         left_on=["analysis_id", "entity_type", "entity_id"],
                         right_on=["analysis_id", "kind", "entity_id"], how="left", validate="many_to_one")
    if linked.evidence_id.isna().any():
        raise ValueError("知识证据引用了不存在的分析/实体。")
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


def markdown_table(table: pd.DataFrame, columns: list[str], limit: int | None = None) -> str:
    selected = table.reindex(columns=columns)
    if limit is not None:
        selected = selected.head(limit)
    if selected.empty:
        return "无符合条件的记录。"
    labels = {"analysis_id": "分析", "ion_mode": "模式", "comparison": "比较", "design": "设计",
              "input_features": "输入特征数", "significant_features": "显著特征数", "quantification_type": "定量类型",
              "area_type": "面积口径", "evidence_id": "证据 ID", "entity_id": "实体 ID", "name": "候选名称",
              "p_value": "P", "fdr": "源 FDR", "log2fc": "log2FC", "annotation_basis": "鉴定依据",
              "quality_flags": "质量标记", "pathway_id": "通路 ID", "pathway_name": "通路名称",
              "hits": "命中数", "pathway_size": "背景内通路大小", "background_size": "背景数", "query_size": "查询数",
              "pathway_fdr_bh": "通路 FDR", "impact": "Impact", "knowledge_id": "知识 ID", "data_evidence_id": "数据证据 ID",
              "source_id": "来源标识", "source_locator": "来源定位", "evidence_text": "证据摘要",
              "reviewer": "审核人", "reviewed_at": "审核时间", "item": "项目", "value": "记录值",
              "group": "组别", "measurement_count": "测定数", "identity_id": "审核身份 ID", "identity_label": "审核身份名称",
              "identity_ready": "身份审核可用", "anchor_eligible": "可作支持锚点", "mechanism_id": "机制分组",
              "reason": "限制标记", "detail": "说明"}
    lines = ["| " + " | ".join(labels.get(col, col) for col in columns) + " |", "| " + " | ".join(["---"] * len(columns)) + " |"]
    lines.extend("| " + " | ".join(text_cell(v) for v in row) + " |" for row in selected.itertuples(index=False, name=None))
    return "\n".join(lines)


def field_table(values: dict[str, Any], labels: dict[str, str]) -> str:
    rows = [{"item": label, "value": values.get(key, "未记录")} for key, label in labels.items()]
    return markdown_table(pd.DataFrame(rows), ["item", "value"])


def render_report(data: dict[str, Any], tables: dict[str, pd.DataFrame], top_n: int) -> str:
    study = data["study"]
    lines = [f"# {text_prose(study['title'])}", "", "状态：科学报告草稿，待研究者审核。", "",
             f"生成时间（UTC）：{text_prose(data['created_at'])}", "", "## 摘要", "",
             f"本报告整理 {len(data['analyses'])} 项独立呈现的分析及 {len(data['pathways'])} 项正式通路结果，数值均沿用上游结果。", ""]
    for item in records(tables["analysis_overview"]):
        lines += [f"- {text_prose(item['analysis_id'])}：{item['input_features']} 个输入特征，{item['significant_features']} 个达到源统计阈值。"]
    lines += ["", "本研究数据支持的观察与待验证解释分开呈现；本报告未建立暴露、通路或疾病之间的因果链。", "",
             "## 研究问题与背景", "", text_prose(study["research_question"]), "",
             f"物种：{text_prose(study['organism'])}；样本类型：{text_prose(study['sample_type'])}；研究设计：{ {'independent': '独立组', 'paired': '配对', 'longitudinal': '纵向'}[study['design']]}。", "",
             f"用户提供的暴露背景：{text_prose(study['exposure_context'])}。", "",
             f"用户提供的疾病背景：{text_prose(study['disease_context'])}。", "",
             "背景为输入描述，本报告不据此判定实测暴露、疾病诊断或因果关系。", "",
             "## 分析概览", "", markdown_table(tables["analysis_overview"], ["analysis_id", "ion_mode", "comparison", "design", "input_features", "significant_features", "quantification_type", "area_type"]), "",
             "各分析分别统计；不汇总为独立或已确证代谢物总数。", ""]
    if data["summary"]:
        lines += ["## 代谢物候选证据汇总", "", field_table(data["summary"].get("summary") or {},
                  {"input_features": "输入特征数", "candidate_groups": "候选归组数", "representative_features": "代表特征数",
                   "named_candidate_groups": "有名称候选组数", "excluded_by_review_features": "审核排除特征数"}), "",
                  "候选归组和代表特征沿用审核结果；候选数量不等于标准品确证代谢物数量。", ""]
    lines += ["## 方法与样本", ""]
    for analysis in data["analyses"]:
        comparison = analysis["comparison_definition"]
        definition = ("整体时间检验，时间点顺序：" + " → ".join(comparison["groups"]) if analysis["design"] == "repeated_measures"
                      else f"目标组 {comparison['target_group']} 相对于参照组 {comparison['reference_group']}")
        lines += [f"### {analysis['analysis_id']}", "", text_prose(definition) + "。", "",
                  markdown_table(pd.DataFrame([{"group": group, "measurement_count": count} for group, count in analysis["sample_counts"].items()]),
                                 ["group", "measurement_count"]), "",
                  "上表沿用源报告的组别测定计数；配对/整体分析的测定数不等同于独立人员数。", "",
                  field_table(analysis["summary"], {"valid_tests": "有效特征检验数", "matched_pairs": "匹配配对数（如适用）",
                              "complete_subjects": "完整访视人员数（如适用）", "minimum_feature_pairs": "逐特征最少有效配对数",
                              "minimum_feature_subjects": "逐特征最少有效人员数"}), "",
                  "统计方法与预设阈值：", "",
                  field_table(analysis["statistics"], {"test": "检验方法", "alternative": "检验方向",
                              "multiple_testing": "多重检验校正", "fdr_scope": "源 FDR 范围", "effect_size": "效应量定义",
                              "confidence_level": "置信水平", "sphericity_correction": "球形性校正（如适用）"}), "",
                  field_table(analysis["thresholds"], {"fdr": "FDR 阈值", "absolute_log2fc": "绝对 log2FC 阈值（两组比较）",
                              "fold_change": "倍数阈值（两组比较）", "minimum_pairs_per_feature": "最低配对数（如适用）",
                              "minimum_subjects_per_feature": "最低人员数（如适用）"}), "",
                  "预处理和定量来源：", "",
                  field_table(analysis["input_provenance"], {"quantification_type": "定量类型", "area_type": "面积口径",
                              "area_unit": "面积单位", "data_scale": "分析尺度", "normalization": "归一化",
                              "imputation": "缺失值处理", "replicate_aggregation": "重复聚合", "drift_correction": "漂移校正",
                              "qc_quality_status": "源 QC 完整性状态"}), "",
                  "批次、进样顺序、配对及其他设计限制见下文逐项列出的源警告；完整诊断记录见结构化 JSON。", ""]
        if analysis.get("figures"):
            lines += _markdown_figure_lines(analysis["figures"])
    lines += ["## 差异特征结果", "", f"各分析分别按源 FDR、P、feature ID 排序，正文最多显示 {top_n} 项显著特征；完整结果见 differential_findings.csv。", ""]
    for analysis in data["analyses"]:
        aid = analysis["analysis_id"]
        frame = tables["evidence"].loc[lambda t: t.analysis_id.eq(aid) & t.kind.eq("feature") & t.significant]
        frame = frame.sort_values(["fdr", "p_value", "entity_id"], kind="stable")
        lines += [f"### {aid}", "", ("整体时间效应；不提供两组升降方向。" if analysis["design"] == "repeated_measures" else "log2FC 的正值表示目标组高于参照组，负值表示低于参照组。"), "",
                  markdown_table(frame, ["evidence_id", "entity_id", "name", "p_value", "fdr", "log2fc", "annotation_basis", "quality_flags"], top_n), ""]
    lines += ["## 通路富集", "", "仅呈现完成并通过来源核验的 ORA。各比较保留各自背景和全通路族 FDR。", ""]
    if not data["pathways"]:
        lines += ["未提供正式完成的通路结果；本报告未进行通路层面解释。", ""]
    for item in data["pathways"]:
        aid = item["analysis_id"]
        lines += [f"### {aid}", "", f"后端：{text_prose(item['backend'])}；物种：{text_prose(item['organism'])}；状态：{text_prose(item['status'])}。", "",
                  field_table(item["summary"], {"background_size": "有效背景化合物数", "query_size": "有效查询化合物数",
                              "tested_pathways": "实际检验通路数", "significant_pathways": "显著通路数"}), ""]
        tested_table = tables["pathway_findings"].loc[lambda t: t.analysis_id.eq(aid)]
        sig_table = tested_table.loc[lambda t: t.significant].sort_values(["pathway_fdr_bh", "pathway_id"])
        pathway_cols = ["pathway_id", "pathway_name", "hits", "pathway_size", "background_size", "query_size", "p_value", "pathway_fdr_bh", "impact"]
        if not sig_table.empty or tested_table.empty:
            lines += ["显著通路正文摘录（完整通路族见附表，固定库快照与来源哈希见运行记录）：", "",
                      markdown_table(sig_table, pathway_cols, top_n), ""]
        else:
            nom_table = tested_table.sort_values(["p_value", "pathway_fdr_bh", "pathway_id"], kind="stable")
            lines += [f"无通路达到预设 FDR 显著性阈值；下表列示按名义 P 值排序的前 {top_n} 条受检通路（仅供探索性核查，不构成富集显著证据；完整通路族见附表）：", "",
                      markdown_table(nom_table, pathway_cols, top_n), ""]
    extra_figures = [fig for fig in data.get("figures", []) if fig.get("section") != "qc"]
    if extra_figures:
        lines += ["## 可视化图表", "", "以下图表直接引用项目输出目录中的真实图像文件，本地 Markdown 阅读器与工作台预览均按相对路径同步呈现。", ""]
        lines += _markdown_figure_lines(extra_figures)
    lines += ["## 生物学解释与机制假说", "", "数据观察、外部知识和模型假说分开保存；以下内容不代表已证明的机制。", ""]
    if data.get("evidence_chains"):
        lines += [f"已导入 {data['evidence_chains']['summary']['candidate_chains']} 条待审核候选证据链；路径、数据关联、冲突和验证建议见下文候选证据链节。", ""]
    elif not data["claims"]:
        lines += [("机制模块本次未生成合格假说；已保留候选、身份审核和证据缺口，请先解决这些限制。" if data.get("mechanism") else
                   "未生成新的机制假说。请补充与当前物种、样本和实体匹配的已审核知识证据；随后可显式启用 Qwen 草稿生成。"), ""]
    for claim in data["claims"]:
        lines += [f"### {text_prose(claim['claim_id'])}：{text_prose(claim['title'])}", "", "类型：待验证假说；状态：待人工审核。", "",
                  text_prose(claim["interpretation"]), "", "证据 ID：" + ", ".join(claim["evidence_ids"]), "",
                  "替代解释与局限：" + text_prose("；".join(claim["limitations"])), "",
                  "建议验证：" + text_prose("；".join(claim["validation_suggestions"])), ""]
        if "alternative_explanations" in claim:
            lines += ["替代解释：" + text_prose("；".join(claim["alternative_explanations"])), "",
                      "验证预测（尚未验证）：" + text_prose(claim["validation_prediction"]), "",
                      "缺失环节：" + text_prose("；".join(claim["evidence_gaps"])), "",
                      "冲突证据 ID：" + (", ".join(claim["contradicting_evidence_ids"]) or "当前输入中未列出；不等于不存在反对证据。"), "",
                      "证据维度（人工声明的来源组不代表已证实独立）：", "",
                      field_table(claim["evidence_dimensions"], {"supporting_identities": "支持的唯一身份数",
                          "declared_support_source_groups": "声明的支持来源组数", "contradicting_source_groups": "反对来源组数",
                          "uncertain_relations": "不确定关系数", "exploratory": "是否探索性"}), ""]
    if data.get("mechanism"):
        lines += ["### 机制实体身份审核", "", "以下为审核表声明及程序资格检查，不代表软件独立完成了化合物确证。", "",
                  markdown_table(pd.DataFrame(data["mechanism"]["identity_audit"]),
                                 ["analysis_id", "entity_id", "identity_id", "identity_label", "identity_ready", "anchor_eligible"], top_n), "",
                  "### 机制证据缺口与未选候选", "", "完整候选、关系和身份审核见机制目录及 report_data.json；下表正文最多展示预设条数。", "",
                  markdown_table(pd.DataFrame(data["mechanism"]["evidence_gaps"]),
                                 ["analysis_id", "mechanism_id", "entity_id", "knowledge_id", "reason", "detail"], top_n), ""]
    lines += ["## 已审核知识来源", "", "审核声明来自输入表；软件检查引用和上下文，不独立证明文献内容真实或适用。", "",
              markdown_table(tables["knowledge_evidence"], ["knowledge_id", "data_evidence_id", "source_id", "source_locator", "evidence_text", "reviewer", "reviewed_at"]), "",
              "## 局限性与证据缺口", ""]
    lines += [f"- {text_prose(w)}" for w in data["warnings"]]
    lines += ["", "## 下一步验证", "", "- 审核关键差异特征的 EIC、积分边界、补峰、检出和插补证据。",
              "- 用适用的标准品或靶向方法核实关键候选身份与相对丰度变化。",
              "- 根据证据缺口设计可区分替代解释的验证；未提供暴露/疾病证据时先补充背景及相应测量。", "",
              "## 产物与可追溯性", "", "数值来自上游完整结果，未重新计算统计检验。输入与输出哈希见 report_manifest.json；",
              "所有特征和通路证据见 evidence.csv；解释到证据的关系见 claim_evidence_map.csv。",
              "模型生成配置和提示词版本见 report_data.json。正文仅为完整附表的确定性摘录。", ""]
    return "\n".join(lines)
