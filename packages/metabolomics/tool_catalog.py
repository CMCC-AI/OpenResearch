"""无 LangChain 依赖的代谢组学确定性工具目录与严格 Schema 校验。"""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
from typing import Annotated, Any, Callable, Literal

import pandas as pd
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field

from i18n import t as _t
from analysis.pathway import PathwayConfig
from storage_paths import portable_path, resolve_input_path, resolve_output_path
from tools.differential_analysis_tool import run_differential_pipeline
from tools.environmental_screening_tool import run_environmental_screening
from tools.evidence_binding_tool import run_evidence_binding
from tools.evidence_chain_tool import run_evidence_chains
from tools.kegg_mapping_tool import run_kegg_mapping
from tools.knowledge_extraction_tool import run_knowledge_extraction
from tools.knowledge_retrieval_tool import run_knowledge_retrieval
from tools.mechanism_inference_tool import run_mechanism_pipeline
from tools.metabolite_summary_tool import run_metabolite_summary_pipeline
from tools.msconvert_tool import (
    convert_batch,
    discover_raw_files,
    is_supported_raw_input,
    resolve_msconvert_path,
)
from tools.msdial_area_export_tool import FILENAMES as AREA_FILENAMES, export_peak_areas
from tools.msdial_parser_tool import export_standard_tables
from tools.msdial_runner import MsdialRunResult, discover_mzml_files, resolve_msdial_path, run_msdial
from tools.mzml_polarity import audit_mzml_files, partition_mzml_files
from tools.pathway_analysis_tool import run_pathway_pipeline, write_mapping_template
from tools.qc_tool import run_qc_pipeline
from tools.report_writer_tool import run_report_pipeline
from tools.sample_metadata_tool import MetadataReviewRequired, prepare_sample_metadata as prepare_metadata_files


EXPECTED_TOOL_ERRORS = (
    FileNotFoundError,
    FileExistsError,
    NotADirectoryError,
    PermissionError,
    ValueError,
    KeyError,
    TypeError,
    OSError,
    pd.errors.EmptyDataError,
    pd.errors.ParserError,
)


def _failure(tool_name: str, exc: Exception) -> dict[str, object]:
    return {
        "success": False,
        "tool_name": tool_name,
        "status": "failed",
        "message": str(exc),
        "summary": {},
        "artifacts": {},
        "warnings": [],
    }


def _collect_raw_files(input_path: Path) -> list[Path]:
    if input_path.exists() and is_supported_raw_input(input_path):
        return [input_path]
    if input_path.is_dir():
        files = discover_raw_files(input_path)
        if files:
            return files
        raise FileNotFoundError(
            _t(f"输入目录中没有发现受支持的原始质谱数据（.raw/.d/.wiff/.wiff2/.lcd）：{input_path}", f"No supported raw mass-spectrometry data (.raw/.d/.wiff/.wiff2/.lcd) found in input directory: {input_path}")
        )
    raise FileNotFoundError(_t(f"原始质谱数据或目录不存在：{input_path}", f"Raw mass-spectrometry file or directory not found: {input_path}"))


def _collect_mzml_files(input_path: Path) -> list[Path]:
    if input_path.is_file() and input_path.suffix.lower() == ".mzml":
        return [input_path]
    if input_path.is_dir():
        files = discover_mzml_files(input_path)
        if files:
            return files
        raise FileNotFoundError(_t(f"输入目录中没有发现 mzML 文件：{input_path}", f"No mzML files found in input directory: {input_path}"))
    raise FileNotFoundError(_t(f"mzML 输入文件或目录不存在：{input_path}", f"mzML input file or directory not found: {input_path}"))


def normalize_mzml_input(value: Any) -> str | list[str]:
    if isinstance(value, str):
        value = value.strip()
        if not value:
            raise ValueError(_t("input_path 不能为空。", "input_path cannot be empty."))
        if not value.startswith("["):
            return value
        try:
            value = json.loads(value)
        except json.JSONDecodeError as exc:
            raise ValueError(_t("input_path 看起来是文件列表，但不是有效 JSON 数组；请使用真实字符串数组。", "input_path looks like a file list but is not a valid JSON array; use a real string array.")) from exc
    if not isinstance(value, list) or not value:
        raise ValueError(_t("input_path 必须是单个路径或非空的路径字符串数组。", "input_path must be a single path or a non-empty array of path strings."))
    if any(not isinstance(item, str) or not item.strip() for item in value):
        raise ValueError(_t("input_path 数组的每一项都必须是非空路径字符串。", "Every item in the input_path array must be a non-empty path string."))
    return [item.strip() for item in value]


def _collect_mzml_inputs(input_path: str | list[str]) -> list[Path]:
    normalized = normalize_mzml_input(input_path)
    values = [normalized] if isinstance(normalized, str) else normalized
    collected: list[Path] = []
    seen: set[Path] = set()
    for value in values:
        source = resolve_input_path(value)
        for path in _collect_mzml_files(source):
            resolved = path.resolve()
            if resolved not in seen:
                seen.add(resolved)
                collected.append(resolved)
    return collected


def _msdial_artifacts(result: MsdialRunResult) -> dict[str, str]:
    run_dir = Path(result.output_dir)
    candidates = {
        "output_dir": run_dir,
        "method_file": Path(result.method_file),
        "processing_manifest_json": run_dir / "processing_manifest.json",
        "processing_manifest_csv": run_dir / "processing_manifest.csv",
        "log": run_dir / "msdial.log",
        "runner_log": run_dir / "runner.log",
        "polarity_audit": run_dir / "polarity_audit.csv",
        "alignment_table": run_dir / "alignment_result.csv",
        "feature_table": run_dir / "feature_table.csv",
        "intensity_matrix": run_dir / "peak_intensity_matrix.csv",
        "annotation_table": run_dir / "peak_annotation_table.csv",
        **{name: run_dir / filename for name, filename in AREA_FILENAMES.items()},
    }
    return {
        "msdial_run_dir": portable_path(run_dir),
        **{name: portable_path(path) for name, path in candidates.items() if path.exists()},
    }


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ConvertRawArgs(StrictModel):
    input_path: str
    output_dir: str = "outputs/msconvert"
    centroid: Literal["vendor", "cwt", "none"] = "vendor"
    overwrite: bool = False
    msconvert_path: str | None = None


def tool_convert_raw_data(args: ConvertRawArgs) -> dict[str, object]:
    tool_name = "convert_raw_data"
    try:
        source = resolve_input_path(args.input_path)
        destination = resolve_output_path(args.output_dir)
        raw_files = _collect_raw_files(source)
        executable = resolve_msconvert_path(args.msconvert_path) if args.msconvert_path else None
        table = convert_batch(
            raw_files,
            destination,
            executable=executable,
            centroid=args.centroid,
            overwrite=args.overwrite,
        )
        if "status" not in table.columns:
            raise ValueError(_t("转码结果缺少 status 字段。", "Conversion output is missing the status field."))

        counts = {
            status: int(count)
            for status, count in table["status"].value_counts().to_dict().items()
        }
        failed_count = counts.get("failed", 0)
        success_count = counts.get("success", 0)
        skipped_count = counts.get("skipped", 0)
        if failed_count == 0:
            status = "success"
        elif success_count or skipped_count:
            status = "partial"
        else:
            status = "failed"

        mzml_files: list[str] = []
        if "output_file" in table.columns:
            for value in table.loc[table.status.isin(["success", "skipped"]), "output_file"].dropna().tolist():
                output_file = Path(str(value))
                if output_file.is_file():
                    mzml_files.append(portable_path(output_file))

        polarity_audit = audit_mzml_files(mzml_files)
        audit_path = destination / "mzml_polarity_audit.csv"
        polarity_audit.to_csv(audit_path, index=False, encoding="utf-8-sig")
        partitions = partition_mzml_files(polarity_audit)
        invalid_count = int(polarity_audit.status.ne("valid").sum())
        if invalid_count:
            status = "failed"

        warnings: list[str] = []
        if skipped_count:
            warnings.append(_t(f"{skipped_count} 个已有 mzML 文件未覆盖并被跳过。", f"{skipped_count} existing mzML files were skipped because overwrite was not requested."))
        if failed_count:
            warnings.append(_t(f"{failed_count} 个原始输入转码失败，请查看 conversion_manifest.csv。", f"{failed_count} raw inputs failed conversion; see conversion_manifest.csv."))
        if invalid_count:
            warnings.append(_t(f"{invalid_count} 个 mzML 未通过扫描离子模式审查，请查看 mzml_polarity_audit.csv。", f"{invalid_count} mzML files failed ion-mode audit; see mzml_polarity_audit.csv."))
        return {
            "success": failed_count == 0 and invalid_count == 0,
            "tool_name": tool_name,
            "status": status,
            "message": _t(
                (
                    f"RAW 转换完成：共 {len(table)} 个，成功 {success_count} 个，"
                    f"跳过 {skipped_count} 个，失败 {failed_count} 个。"
                    f" mzML 模式审查未通过 {invalid_count} 个。"
                ),
                (
                    f"RAW conversion complete: {len(table)} total, {success_count} succeeded, "
                    f"{skipped_count} skipped, {failed_count} failed, "
                    f"{invalid_count} failed mzML ion-mode audit."
                ),
            ),
            "summary": {
                "input_count": len(table),
                "success_count": success_count,
                "skipped_count": skipped_count,
                "failed_count": failed_count,
                "centroid": args.centroid,
                "overwrite": args.overwrite,
                "polarity_invalid_count": invalid_count,
            },
            "artifacts": {
                "conversion_manifest": portable_path(destination / "conversion_manifest.csv"),
                "mzml_files": mzml_files,
                "mzml_files_pos": [portable_path(Path(value)) for value in partitions["pos"]],
                "mzml_files_neg": [portable_path(Path(value)) for value in partitions["neg"]],
                "polarity_audit": portable_path(audit_path),
            },
            "warnings": warnings,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(tool_name, exc)


class RunMsdialArgs(StrictModel):
    input_path: Annotated[str | list[str], BeforeValidator(normalize_mzml_input)]
    polarity: Literal["pos", "neg"]
    target_omics: str = "Metabolomics"
    output_root: str = "outputs/msdial"
    alignment_reference_file_id: int = 0
    run_id: str | None = None
    save_project: bool = False
    timeout_seconds: float | None = None
    stall_timeout_seconds: float | None = None


def tool_run_msdial_annotation(args: RunMsdialArgs) -> dict[str, object]:
    tool_name = "run_msdial_annotation"
    try:
        destination = resolve_output_path(args.output_root)
        mzml_files = _collect_mzml_inputs(args.input_path)
        executable = resolve_msdial_path()
        result = run_msdial(
            mzml_files,
            destination,
            executable,
            run_id=args.run_id or None,
            save_project=args.save_project,
            polarity=args.polarity,
            target_omics=args.target_omics,
            alignment_reference_file_id=args.alignment_reference_file_id,
            timeout_seconds=args.timeout_seconds,
            stall_timeout_seconds=args.stall_timeout_seconds,
        )
        success = result.status == "success"
        warnings = [] if success else [result.message]
        return {
            "success": success,
            "tool_name": tool_name,
            "status": result.status,
            "message": result.message,
            "summary": {
                "run_id": result.run_id,
                "input_count": result.input_count,
                "polarity": args.polarity,
                "target_omics": args.target_omics,
                "alignment_reference_file_id": args.alignment_reference_file_id,
                "elapsed_seconds": result.elapsed_seconds,
                "return_code": result.return_code,
                "failure_reason": result.failure_reason,
            },
            "artifacts": _msdial_artifacts(result),
            "warnings": warnings,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(tool_name, exc)


class ParseMsdialArgs(StrictModel):
    native_dir: str
    sample_names: list[str]
    output_dir: str = "outputs/msdial_parsed"
    overwrite: bool = False


def tool_parse_msdial_results(args: ParseMsdialArgs) -> dict[str, object]:
    tool_name = "parse_msdial_results"
    try:
        source = resolve_input_path(args.native_dir)
        if not source.is_dir():
            raise NotADirectoryError(_t(f"MS-DIAL 原生结果目录不存在：{source}", f"MS-DIAL native results directory not found: {source}"))
        selected_samples = [name.strip() for name in args.sample_names if name.strip()]
        if not selected_samples:
            raise ValueError(_t("至少需要提供一个样本名称。", "At least one sample name is required."))
        destination = resolve_output_path(args.output_dir)
        expected_files = (
            "alignment_result.csv",
            "feature_table.csv",
            "peak_intensity_matrix.csv",
            "peak_annotation_table.csv",
        )
        existing = [name for name in expected_files if (destination / name).exists()]
        if existing and not args.overwrite:
            raise FileExistsError(_t(f"标准解析结果已存在，确认覆盖后再运行：{', '.join(existing)}", f"Standard parsed results already exist; confirm overwrite before rerunning: {', '.join(existing)}"))
        destination.mkdir(parents=True, exist_ok=True)
        paths = export_standard_tables(source, destination, selected_samples)
        return {
            "success": True,
            "tool_name": tool_name,
            "status": "success",
            "message": _t("MS-DIAL 原生结果已导出为项目标准 CSV。", "MS-DIAL native results exported to standard project CSVs."),
            "summary": {
                "sample_count": len(selected_samples),
                "table_count": len(paths),
                "overwrite": args.overwrite,
            },
            "artifacts": {name: portable_path(path) for name, path in paths.items()},
            "warnings": [_t("已覆盖原有标准结果。", "Existing standard results were overwritten.")] if existing else [],
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(tool_name, exc)


class ExportMsdialAreasArgs(StrictModel):
    run_dir: str
    output_dir: str | None = None
    overwrite: bool = False


def tool_export_msdial_peak_areas(args: ExportMsdialAreasArgs) -> dict[str, object]:
    tool_name = "export_msdial_peak_areas"
    try:
        source = resolve_input_path(args.run_dir)
        destination = resolve_output_path(args.output_dir or args.run_dir)
        paths = export_peak_areas(source, destination, overwrite=args.overwrite)
        return {
            "success": True,
            "status": "success",
            "tool_name": tool_name,
            "message": _t("跨样本峰面积及审计文件已导出。", "Cross-sample peak areas and audit files exported."),
            "summary": {"quantification_type": "area", "reintegration_performed": False},
            "artifacts": {
                "msdial_run_dir": portable_path(source),
                **{name: portable_path(path) for name, path in paths.items()},
            },
            "warnings": [_t("积分准确性需独立核查；已有 QC 和差异结果仍使用峰高。", "Integration accuracy requires independent verification; existing QC and differential results still use peak heights.")],
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(tool_name, exc)


class PrepareMetadataArgs(StrictModel):
    input_dir: str
    description: str
    output_dir: str = "outputs/metadata"
    rules_config: dict[str, object] | None = None
    extensions: list[str] | None = None
    recursive: bool = False


def tool_prepare_sample_metadata(args: PrepareMetadataArgs) -> dict[str, object]:
    try:
        return {
            **prepare_metadata_files(
                args.input_dir,
                args.description,
                args.output_dir,
                args.rules_config,
                args.extensions,
                args.recursive,
            ),
            "tool_name": "prepare_sample_metadata",
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure("prepare_sample_metadata", exc)


class QcArgs(StrictModel):
    msdial_run_dir: str
    sample_metadata_path: str
    output_dir: str = "outputs/qc"
    area_type: Literal["zero", "baseline"]
    parameters: dict[str, object] | None = None


def tool_run_metabolomics_qc(args: QcArgs) -> dict[str, object]:
    name = "run_metabolomics_qc"
    try:
        if args.parameters and "area_type" in args.parameters:
            raise ValueError(_t("请使用显式 area_type 参数，不要在 parameters 中重复传递。", "Use the explicit area_type argument instead of repeating it in parameters."))
        result = run_qc_pipeline(
            resolve_input_path(args.msdial_run_dir),
            resolve_input_path(args.sample_metadata_path),
            resolve_output_path(args.output_dir),
            area_type=args.area_type,
            **(args.parameters or {}),
        )
        return {
            "success": result.ready_for_statistics,
            "tool_name": name,
            "status": result.status,
            "ready_for_statistics": result.ready_for_statistics,
            "message": _t(f"M05 {result.status}: 保留 {result.summary['retained_features']} 个特征。", f"M05 {result.status}: {result.summary['retained_features']} features retained."),
            "summary": result.summary,
            "warnings": result.warnings,
            "artifacts": {
                "qc_dir": portable_path(resolve_output_path(args.output_dir)),
                **{k: portable_path(v) for k, v in result.artifacts.items()},
            },
        }
    except MetadataReviewRequired as exc:
        return {
            "success": False,
            "tool_name": name,
            "status": "needs_review",
            "ready_for_statistics": False,
            "message": str(exc),
            "summary": {},
            "artifacts": {},
            "warnings": [],
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class DifferentialArgs(StrictModel):
    qc_matrix_path: str | None = None
    analysis_metadata_path: str | None = None
    qc_feature_metrics_path: str | None = None
    qc_report_path: str | None = None
    reference_group: str | None = None
    target_group: str | None = None
    output_dir: str = "outputs/differential"
    analysis_parameters: dict[str, object] | None = None
    overwrite: bool = False
    analysis_design: Literal["independent", "paired", "repeated_measures"] | None = None
    subject_column: str | None = None
    min_pairs: int | None = None
    groups: list[str] | None = None
    min_subjects: int | None = None
    qc_dir: str | None = None
    allow_legacy: bool | None = None
    covariates: list[str] | None = None


def tool_run_metabolomics_differential_analysis(args: DifferentialArgs) -> dict[str, object]:
    tool_name = "run_metabolomics_differential_analysis"
    try:
        supplied = (
            args.qc_matrix_path,
            args.analysis_metadata_path,
            args.qc_feature_metrics_path,
            args.qc_report_path,
        )
        resolved = [resolve_input_path(path) if path is not None else None for path in supplied]
        destination = resolve_output_path(args.output_dir)
        result = run_differential_pipeline(
            qc_matrix_path=resolved[0],
            analysis_metadata_path=resolved[1],
            qc_feature_metrics_path=resolved[2],
            qc_report_path=resolved[3],
            reference_group=args.reference_group,
            target_group=args.target_group,
            output_dir=destination,
            config=args.analysis_parameters,
            overwrite=args.overwrite,
            analysis_design=args.analysis_design,
            subject_column=args.subject_column,
            min_pairs=args.min_pairs,
            groups=args.groups,
            min_subjects=args.min_subjects,
            qc_dir=resolve_input_path(args.qc_dir) if args.qc_dir is not None else None,
            allow_legacy=args.allow_legacy,
            covariates=args.covariates,
        )
        return {
            "success": True,
            "tool_name": tool_name,
            "status": "success",
            "message": _t(
                (
                    f"M06 差异分析完成：检验 {result.summary['valid_tests']} 个 feature，"
                    f"显著 {result.summary['significant_features']} 个。"
                ),
                (
                    f"M06 differential analysis complete: {result.summary['valid_tests']} features tested, "
                    f"{result.summary['significant_features']} significant."
                ),
            ),
            "summary": result.summary,
            "artifacts": {
                "differential_dir": portable_path(destination),
                **{name: portable_path(path) for name, path in result.artifacts.items()},
            },
            "warnings": result.warnings,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(tool_name, exc)


class SummaryArgs(StrictModel):
    manifest_path: str | None = None
    output_dir: str = "outputs/metabolite_summary"
    review_csv: str | None = None
    overwrite: bool = False
    summary_config: dict[str, object] | None = None
    modes: list[dict[str, object]] | None = None


def tool_summarize_metabolite_changes(args: SummaryArgs) -> dict[str, object]:
    name = "summarize_metabolite_changes"
    try:
        destination = resolve_output_path(args.output_dir)
        manifest_path = args.manifest_path
        if manifest_path and (args.summary_config is not None or args.modes is not None):
            raise ValueError(_t("manifest_path 不得与 summary_config/modes 混用。", "manifest_path cannot be combined with summary_config/modes."))
        if not manifest_path:
            from analysis.metabolite_summary import SummaryConfig

            if "groups" not in (args.summary_config or {}):
                raise ValueError(_t("summary_config 必须显式指定三个有序 groups。", "summary_config must explicitly specify three ordered groups."))
            SummaryConfig(**(args.summary_config or {}))
            if not args.modes:
                raise ValueError(_t("自动生成汇总清单需要 modes。", "Generating a summary manifest automatically requires modes."))
            for mode in args.modes:
                if mode.get("ion_mode") not in {"pos", "neg"}:
                    raise ValueError(_t("modes.ion_mode 必须为 pos/neg。", "modes.ion_mode must be pos/neg."))
                resolve_input_path(str(mode["qc_dir"]))
                for source in mode["analysis_dirs"]:  # type: ignore[index]
                    resolve_input_path(str(source))
                if mode.get("annotation_csv"):
                    resolve_input_path(str(mode["annotation_csv"]))
            destination.mkdir(parents=True, exist_ok=True)
            manifest_file = destination / "workflow_summary_manifest.json"
            if manifest_file.exists() and not args.overwrite:
                raise FileExistsError(_t("自动汇总清单已存在，请使用新输出目录。", "The automatic summary manifest already exists; use a new output directory."))
            manifest_file.write_text(
                json.dumps(
                    {"schema_version": 1, "config": args.summary_config, "modes": args.modes},
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            manifest_path = str(manifest_file)
        result = run_metabolite_summary_pipeline(
            resolve_input_path(manifest_path),
            destination,
            resolve_input_path(args.review_csv) if args.review_csv else None,
            args.overwrite,
        )
        return {
            "success": True,
            "tool_name": name,
            "status": "success",
            "message": _t(f"代谢物证据汇总完成：{result.summary['input_features']} 个特征；候选数量不等于唯一代谢物数量。", f"Metabolite evidence summary complete: {result.summary['input_features']} features; candidate counts do not equal unique metabolite counts."),
            "summary": result.summary,
            "artifacts": {
                "summary_dir": portable_path(destination),
                "summary_manifest": portable_path(resolve_input_path(manifest_path)),
                **{key: portable_path(path) for key, path in result.artifacts.items()},
            },
            "warnings": result.warnings,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class PreparePathwayArgs(StrictModel):
    summary_dir: str
    output_dir: str = "outputs/pathway_mapping"
    auto_fill: bool = False
    reference_csv: str | None = None
    mapping_csv: str | None = None
    organism: str = "hsa"


def tool_prepare_pathway_mapping(args: PreparePathwayArgs) -> dict[str, object]:
    name = "prepare_pathway_mapping"
    try:
        if args.auto_fill:
            result = run_kegg_mapping(
                resolve_input_path(args.summary_dir),
                resolve_output_path(args.output_dir),
                reference_csv=resolve_input_path(args.reference_csv) if args.reference_csv else None,
                mapping_csv=resolve_input_path(args.mapping_csv) if args.mapping_csv else None,
                organism=args.organism,
            )
            return {
                "success": True,
                "tool_name": name,
                "status": result.status,
                "message": _t(f"已自动填写 {result.summary['auto_filled']} 个 KEGG ID 候选；请引导用户在工作台“科研审核”批准后继续通路分析。", f"Auto-filled {result.summary['auto_filled']} KEGG ID candidates; ask the user to approve them in the workbench Scientific Review tab before pathway analysis."),
                "summary": result.summary,
                "warnings": result.warnings,
                "artifacts": {
                    "summary_dir": args.summary_dir,
                    **{key: portable_path(path) for key, path in result.artifacts.items()},
                },
            }
        if args.reference_csv is not None or args.mapping_csv is not None:
            raise ValueError(_t("reference_csv/mapping_csv 需要设置 auto_fill=true。", "reference_csv/mapping_csv require auto_fill=true."))
        path = write_mapping_template(resolve_input_path(args.summary_dir), resolve_output_path(args.output_dir))
        return {
            "success": True,
            "tool_name": name,
            "status": "needs_review",
            "message": _t("映射模板已生成，需用户在科研审核台核对并批准 KEGG ID 后继续通路分析。", "Mapping template generated; the user must review and approve KEGG IDs in Scientific Review before pathway analysis."),
            "summary": {},
            "warnings": [],
            "artifacts": {"compound_mapping": portable_path(path), "summary_dir": args.summary_dir},
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class PathwayArgs(StrictModel):
    summary_dir: str
    compound_mapping: str
    organism: str
    comparison: str
    output_dir: str = "outputs/pathway"
    prepare_only: bool = True
    pathway_fdr: float = 0.05
    require_qc_enabled: bool = True
    library_version: Literal["current", "v2018"] = "current"
    backend: Literal["api", "local", "python_ora"] = "local"
    library_dir: str | None = None
    allow_tentative_annotations: bool = False


def tool_run_metabolomics_pathway_analysis(args: PathwayArgs) -> dict[str, object]:
    name = "run_metabolomics_pathway_analysis"
    try:
        result = run_pathway_pipeline(
            resolve_input_path(args.summary_dir),
            resolve_input_path(args.compound_mapping),
            args.organism,
            args.comparison,
            resolve_output_path(args.output_dir),
            PathwayConfig(
                library_version=args.library_version,
                pathway_fdr=args.pathway_fdr,
                require_qc_enabled=args.require_qc_enabled,
                backend=args.backend,
                allow_tentative_annotations=args.allow_tentative_annotations,
            ),
            prepare_only=args.prepare_only,
            library_dir=resolve_input_path(args.library_dir) if args.library_dir else None,
        )
        return {
            "success": True,
            "tool_name": name,
            "status": result.status,
            "message": _t(f"通路模块状态：{result.status}；completed 或 completed_no_significant_pathways 表示已完成正式计算。", f"Pathway module status: {result.status}; completed or completed_no_significant_pathways means formal computation finished."),
            "summary": result.summary,
            "warnings": result.warnings,
            "artifacts": {
                "pathway_dir": portable_path(result.artifacts["analysis_report"].parent),
                **{key: portable_path(path) for key, path in result.artifacts.items()},
            },
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class ScreeningArgs(StrictModel):
    annotation_table: str
    ion_mode: Literal["pos", "neg"] | None = None
    output_dir: str = "outputs/environmental_screening"
    msp_libraries: list[str] | None = None
    output_prefix: str | None = None
    include_structural_alerts: bool = True
    area_matrix: str | None = None
    sample_metadata: str | None = None
    group_order: list[str] | None = None
    suspect_list_csv: str | None = None
    allow_without_msp: bool = False
    mass_tolerance_ppm: float = 10.0


def tool_screen_environmental_candidates(args: ScreeningArgs) -> dict[str, object]:
    tool_name = "screen_environmental_candidates"
    try:
        annotation = resolve_input_path(args.annotation_table)
        if not annotation.is_file():
            raise FileNotFoundError(_t(f"注释表不存在：{annotation}", f"Annotation table not found: {annotation}"))
        destination = resolve_output_path(args.output_dir)
        libraries = [resolve_input_path(path) for path in args.msp_libraries] if args.msp_libraries else None
        area_matrix = resolve_input_path(args.area_matrix) if args.area_matrix else None
        sample_metadata = resolve_input_path(args.sample_metadata) if args.sample_metadata else None
        result = run_environmental_screening(
            annotation_table=annotation,
            output_dir=destination,
            ion_mode=args.ion_mode,
            msp_libraries=libraries,
            output_prefix=args.output_prefix,
            include_structural_alerts=args.include_structural_alerts,
            area_matrix=area_matrix,
            sample_metadata=sample_metadata,
            group_order=args.group_order,
            suspect_list_csv=resolve_input_path(args.suspect_list_csv) if args.suspect_list_csv else None,
            allow_without_msp=args.allow_without_msp,
            mass_tolerance_ppm=args.mass_tolerance_ppm,
        )
        screened_table = Path(result.screened_table)
        candidate_table = Path(result.candidate_table)
        warnings = []
        if result.candidate_count == 0:
            warnings.append(_t("本次规则筛查未发现环境污染物候选。", "This rule-based screen found no environmental contaminant candidates."))
        artifacts = {
            "screened_table": portable_path(screened_table),
            "candidate_table": portable_path(candidate_table),
        }
        if result.source_summary_table:
            artifacts["source_summary_table"] = portable_path(Path(result.source_summary_table))
        if result.trajectory_table:
            artifacts["trajectory_table"] = portable_path(Path(result.trajectory_table))
        return {
            "success": True,
            "tool_name": tool_name,
            "status": "success",
            "message": _t(f"环境污染物筛查完成：共 {result.total_features} 个特征，发现 {result.candidate_count} 个候选。", f"Environmental contaminant screening complete: {result.total_features} features, {result.candidate_count} candidates found."),
            "summary": {
                "total_features": result.total_features,
                "candidate_count": result.candidate_count,
                "library_count": result.library_count,
                "ion_mode": args.ion_mode,
                "include_structural_alerts": args.include_structural_alerts,
            },
            "artifacts": artifacts,
            "warnings": warnings,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(tool_name, exc)


class ReportArgs(StrictModel):
    output_dir: str = "outputs/report"
    manifest_path: str | None = None
    report_input: dict[str, Any] | None = None
    narrative_mode: Literal["template", "qwen"] = "template"
    top_n: int = 20
    allow_legacy: bool = False
    mechanism_dir: str | None = None
    evidence_chain_dir: str | None = None


def tool_generate_scientific_report(args: ReportArgs) -> dict[str, object]:
    name = "generate_scientific_report"
    try:
        result = run_report_pipeline(
            args.manifest_path,
            args.output_dir,
            report_input=args.report_input,
            narrative_mode=args.narrative_mode,
            top_n=args.top_n,
            allow_legacy=args.allow_legacy,
            mechanism_dir=args.mechanism_dir,
            evidence_chain_dir=args.evidence_chain_dir,
        )
        return {
            "success": True,
            "tool_name": name,
            "status": result.status,
            "review_status": "needs_review",
            "message": _t("科学报告及证据附表已生成，解释与结论待研究者审核。", "Scientific report and evidence tables generated; interpretations and conclusions await researcher review."),
            "summary": result.summary,
            "warnings": result.warnings,
            "artifacts": {key: portable_path(path) for key, path in result.artifacts.items()},
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class MechanismArgs(StrictModel):
    output_dir: str = "outputs/mechanism"
    manifest_path: str | None = None
    mechanism_input: dict[str, Any] | None = None
    mode: Literal["template", "qwen"] = "template"
    max_hypotheses: int = 10
    allow_exploratory: bool = False
    allow_legacy: bool = False


def tool_infer_metabolomics_mechanisms(args: MechanismArgs) -> dict[str, object]:
    name = "infer_metabolomics_mechanisms"
    try:
        result = run_mechanism_pipeline(
            args.manifest_path,
            args.output_dir,
            mechanism_input=args.mechanism_input,
            mode=args.mode,
            max_hypotheses=args.max_hypotheses,
            allow_exploratory=args.allow_exploratory,
            allow_legacy=args.allow_legacy,
        )
        return {
            "success": True,
            "tool_name": name,
            "status": result.status,
            "review_status": "needs_review",
            "message": _t("机制候选、证据关系和验证建议已生成，假说待研究者审核。", "Mechanism candidates, evidence relations, and validation suggestions generated; hypotheses await researcher review."),
            "summary": result.summary,
            "warnings": result.warnings,
            "artifacts": {key: portable_path(path) for key, path in result.artifacts.items()},
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class RetrievalArgs(StrictModel):
    output_dir: str = "outputs/knowledge_retrieval"
    manifest_path: str | None = None
    retrieval_input: dict[str, Any] | None = None
    ctd_cache_dir: str = "outputs/knowledge_cache/ctd"
    refresh_ctd: bool = False
    timeout_seconds: float = 45.0


def tool_retrieve_mechanism_knowledge(args: RetrievalArgs) -> dict[str, object]:
    name = "retrieve_mechanism_knowledge"
    try:
        result = run_knowledge_retrieval(
            args.manifest_path,
            args.output_dir,
            retrieval_input=args.retrieval_input,
            ctd_cache_dir=args.ctd_cache_dir,
            refresh_ctd=args.refresh_ctd,
            timeout_seconds=args.timeout_seconds,
        )
        return {**result, "tool_name": name}
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class ExtractionArgs(StrictModel):
    output_dir: str = "outputs/knowledge_extraction"
    manifest_path: str | None = None
    extraction_input: dict[str, Any] | None = None


def tool_extract_mechanism_relations(args: ExtractionArgs) -> dict[str, object]:
    try:
        return {
            **run_knowledge_extraction(
                args.output_dir, manifest_path=args.manifest_path, extraction_input=args.extraction_input
            ),
            "tool_name": "extract_mechanism_relations",
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure("extract_mechanism_relations", exc)


class BindingArgs(StrictModel):
    output_dir: str = "outputs/evidence_binding"
    manifest_path: str | None = None
    binding_input: dict[str, Any] | None = None


def tool_bind_experiment_evidence(args: BindingArgs) -> dict[str, object]:
    try:
        return {
            **run_evidence_binding(
                args.output_dir, manifest_path=args.manifest_path, binding_input=args.binding_input
            ),
            "tool_name": "bind_experiment_evidence",
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure("bind_experiment_evidence", exc)


class ChainArgs(StrictModel):
    output_dir: str = "outputs/evidence_chains"
    manifest_path: str | None = None
    chain_input: dict[str, Any] | None = None


def tool_build_mechanism_evidence_chains(args: ChainArgs) -> dict[str, object]:
    try:
        return {
            **run_evidence_chains(
                args.output_dir, manifest_path=args.manifest_path, chain_input=args.chain_input
            ),
            "tool_name": "build_mechanism_evidence_chains",
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure("build_mechanism_evidence_chains", exc)


class PreparePathwayLibraryArgs(StrictModel):
    organism: str = "hsa"
    source: Literal["kegg_rest", "metaboanalyst"] = "kegg_rest"
    output_dir: str | None = None


def tool_prepare_pathway_library(args: PreparePathwayLibraryArgs) -> dict[str, object]:
    name = "prepare_pathway_library"
    try:
        from storage_paths import get_database_root
        from tools.pathway_analysis_tool import download_kegg_pathway_snapshot, download_library_snapshot

        org = args.organism.strip().lower()
        if args.output_dir:
            out_dir = resolve_output_path(args.output_dir)
            allow_db = False
        else:
            out_dir = get_database_root() / "pathway" / args.source / org / "current"
            allow_db = True
        if args.source == "kegg_rest":
            saved = download_kegg_pathway_snapshot(org, out_dir, allow_database_dir=allow_db)
        else:
            saved = download_library_snapshot(org, out_dir)
        return {
            "success": True,
            "tool_name": name,
            "status": "completed",
            "message": _t(f"已下载 {org} ({args.source}) 通路库快照：{saved}", f"Downloaded {org} ({args.source}) pathway library snapshot: {saved}"),
            "summary": {"organism": org, "source": args.source},
            "artifacts": {"library_dir": str(saved)},
            "warnings": [],
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class DraftKnowledgeArgs(StrictModel):
    extraction_dir: str
    analysis_id: str
    organism: str
    sample_type: str
    output_dir: str = "outputs/mechanism_review"
    identity_csv: str | None = None
    pathway_members_csv: str | None = None
    max_rows: int = 200


def tool_draft_mechanism_knowledge(args: DraftKnowledgeArgs) -> dict[str, object]:
    name = "draft_mechanism_knowledge"
    try:
        from tools.knowledge_draft_tool import draft_mechanism_knowledge

        return {
            **draft_mechanism_knowledge(
                args.extraction_dir,
                args.analysis_id,
                args.organism,
                args.sample_type,
                args.output_dir,
                identity_csv=args.identity_csv,
                pathway_members_csv=args.pathway_members_csv,
                max_rows=args.max_rows,
            ),
            "tool_name": name,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class ExposomeIntegrationArgs(StrictModel):
    pollutant_candidates: str
    pollutant_area_matrix: str
    qc_matrix: str
    sample_metadata: str
    output_dir: str = "outputs/exposome_integration"
    differential_results: str | None = None
    pathway_members: str | None = None
    ctd_relations: str | None = None
    covariates: list[str] | None = None
    min_pollutant_detection_rate: float = 0.2
    min_samples: int = 5
    fdr_threshold: float = 0.05
    max_metabolites: int = 100


def tool_analyze_exposome_integration(args: ExposomeIntegrationArgs) -> dict[str, object]:
    name = "analyze_exposome_integration"
    try:
        from tools.exposome_integration_tool import run_exposome_integration

        return {
            **run_exposome_integration(
                args.pollutant_candidates,
                args.pollutant_area_matrix,
                args.qc_matrix,
                args.sample_metadata,
                args.output_dir,
                differential_results=args.differential_results,
                pathway_members=args.pathway_members,
                ctd_relations=args.ctd_relations,
                covariates=args.covariates,
                min_pollutant_detection_rate=args.min_pollutant_detection_rate,
                min_samples=args.min_samples,
                fdr_threshold=args.fdr_threshold,
                max_metabolites=args.max_metabolites,
            ),
            "tool_name": name,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class GenerateFiguresArgs(StrictModel):
    output_dir: str = "outputs/figures"
    dpi: int = 300
    qc_pca_csv: str | None = None
    differential_results_csv: str | None = None
    source_summary_csv: str | None = None
    pathway_results_csv: str | None = None
    exposome_corr_csv: str | None = None


def tool_generate_metabolomics_figures(args: GenerateFiguresArgs) -> dict[str, object]:
    name = "generate_metabolomics_figures"
    try:
        from tools.figure_export_tool import generate_metabolomics_figures

        return {
            **generate_metabolomics_figures(
                args.output_dir,
                dpi=args.dpi,
                qc_pca_csv=args.qc_pca_csv,
                differential_results_csv=args.differential_results_csv,
                source_summary_csv=args.source_summary_csv,
                pathway_results_csv=args.pathway_results_csv,
                exposome_corr_csv=args.exposome_corr_csv,
            ),
            "tool_name": name,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


class DeliveryBundleArgs(StrictModel):
    output_dir: str = "outputs/delivery"
    bundle_name: str | None = None
    include_audit_revisions: bool = True


def tool_export_delivery_bundle(args: DeliveryBundleArgs) -> dict[str, object]:
    name = "export_delivery_bundle"
    try:
        from tools.delivery_bundle_tool import export_delivery_bundle

        return {
            **export_delivery_bundle(
                args.output_dir,
                bundle_name=args.bundle_name,
                include_audit_revisions=args.include_audit_revisions,
            ),
            "tool_name": name,
        }
    except EXPECTED_TOOL_ERRORS as exc:
        return _failure(name, exc)


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description_zh: str
    description_en: str
    schema: type[BaseModel]
    runner: Callable[[Any], dict[str, object]]

    @property
    def description(self) -> str:
        return _t(self.description_zh, self.description_en)


TOOL_SPECS: tuple[ToolSpec, ...] = (
    ToolSpec(
        "convert_raw_data",
        "将多厂商质谱原始数据（.raw/.d/.wiff/.wiff2/.lcd）批量转码为 .mzML（Thermo 原生快路径 + Wine ProteoWizard 容器兜底）并审核离子模式。",
        "Batch-convert vendor raw mass-spectrometry data (.raw/.d/.wiff/.wiff2/.lcd) to .mzML (native Thermo fast path with Wine ProteoWizard container fallback) and audit ion mode.",
        ConvertRawArgs,
        tool_convert_raw_data,
    ),
    ToolSpec(
        "run_msdial_annotation",
        "对单一离子模式（pos 或 neg）的 mzML 样本集调用 MS-DIAL 执行峰提取、去卷积、谱库注释、跨样本对齐、补峰及双口径峰面积导出。",
        "Run MS-DIAL on a single-ion-mode (pos or neg) mzML set for peak picking, deconvolution, library annotation, cross-sample alignment, gap filling, and dual peak-area export.",
        RunMsdialArgs,
        tool_run_msdial_annotation,
    ),
    ToolSpec(
        "parse_msdial_results",
        "将外部已有的 MS-DIAL .mdalign 原生目录解析导出为项目标准 CSV（若已运行 run_msdial_annotation 则无需重复调用）。",
        "Parse an existing external MS-DIAL .mdalign native directory into standard project CSVs (not needed if run_msdial_annotation was already run).",
        ParseMsdialArgs,
        tool_parse_msdial_results,
    ),
    ToolSpec(
        "export_msdial_peak_areas",
        "为已有 MS-DIAL 5.5 LC-MS 运行补导出零线与扣基线峰面积矩阵及审计文件。",
        "Export zero and baseline-subtracted peak-area matrices and audit files for an existing MS-DIAL 5.5 LC-MS run.",
        ExportMsdialAreasArgs,
        tool_export_msdial_peak_areas,
    ),
    ToolSpec(
        "prepare_sample_metadata",
        "扫描数据目录并生成样本分组草稿（sample_metadata.csv），状态为 needs_review；必须由用户在工作台审核批准后才可用于 M05。",
        "Scan a data directory and generate a sample metadata draft (sample_metadata.csv) with status needs_review; it must be approved by the user in the workbench before M05.",
        PrepareMetadataArgs,
        tool_prepare_sample_metadata,
    ),
    ToolSpec(
        "run_metabolomics_qc",
        "基于已人工审核的样本表和 MS-DIAL 面积矩阵执行 M05 质控过滤、预处理与技术重复聚合（需显式选择 area_type=zero 或 baseline）。",
        "Run M05 QC filtering, preprocessing, and technical-replicate aggregation on the manually reviewed sample table and MS-DIAL area matrices (requires explicit area_type=zero or baseline).",
        QcArgs,
        tool_run_metabolomics_qc,
    ),
    ToolSpec(
        "run_metabolomics_differential_analysis",
        "基于 M05 输出矩阵执行独立组、配对或三时间点重复测量差异统计分析（M06）。",
        "Run M06 differential statistics (independent groups, paired, or three-timepoint repeated measures) on M05 output matrices.",
        DifferentialArgs,
        tool_run_metabolomics_differential_analysis,
    ),
    ToolSpec(
        "summarize_metabolite_changes",
        "汇总三时间点纵向差异特征与候选代谢物证据，保留特征层面 FDR。",
        "Summarize three-timepoint longitudinal differential features and candidate metabolite evidence while keeping feature-level FDR.",
        SummaryArgs,
        tool_summarize_metabolite_changes,
    ),
    ToolSpec(
        "prepare_pathway_mapping",
        "生成代谢物到 KEGG ID 的待审核映射表（可自动精确匹配），必须由用户在工作台批准后才可运行通路 ORA。",
        "Generate a metabolite-to-KEGG-ID mapping table for review (automatic exact matching supported); the user must approve it in the workbench before pathway ORA.",
        PreparePathwayArgs,
        tool_prepare_pathway_mapping,
    ),
    ToolSpec(
        "run_metabolomics_pathway_analysis",
        "基于已审核 KEGG 映射调用本地 MetaboAnalystR（或先 prepare_only=true 准备输入）执行通路富集分析。",
        "Run pathway enrichment with local MetaboAnalystR based on reviewed KEGG mappings (or set prepare_only=true to prepare inputs first).",
        PathwayArgs,
        tool_run_metabolomics_pathway_analysis,
    ),
    ToolSpec(
        "screen_environmental_candidates",
        "从 MS-DIAL 注释结果与本地 GNPS 谱库元数据筛查环境污染物候选及结构警示特征。",
        "Screen environmental contaminant candidates and structural-alert features from MS-DIAL annotations and local GNPS library metadata.",
        ScreeningArgs,
        tool_screen_environmental_candidates,
    ),
    ToolSpec(
        "retrieve_mechanism_knowledge",
        "从 PubMed 与 CTD 毒理数据库检索真实文献摘要与化学-基因/疾病关系快照。",
        "Retrieve real literature abstracts and chemical-gene/disease relation snapshots from PubMed and CTD.",
        RetrievalArgs,
        tool_retrieve_mechanism_knowledge,
    ),
    ToolSpec(
        "extract_mechanism_relations",
        "从 PubMed/CTD 检索包抽取结构化生物学关系（支持 local_csv 传入或模型抽取），保留原文逐字证据。",
        "Extract structured biological relations from PubMed/CTD retrieval packages (local_csv or model extraction) while preserving verbatim source evidence.",
        ExtractionArgs,
        tool_extract_mechanism_relations,
    ),
    ToolSpec(
        "bind_experiment_evidence",
        "将结构化知识关系与 M06/通路及已审核身份表绑定，不篡改统计数值。",
        "Bind structured knowledge relations to M06/pathway results and reviewed identity tables without altering numeric statistics.",
        BindingArgs,
        tool_bind_experiment_evidence,
    ),
    ToolSpec(
        "build_mechanism_evidence_chains",
        "编译暴露—代谢—疾病候选证据链、冲突、证据缺口和验证建议。",
        "Compile exposure-metabolite-disease candidate evidence chains, conflicts, evidence gaps, and validation suggestions.",
        ChainArgs,
        tool_build_mechanism_evidence_chains,
    ),
    ToolSpec(
        "infer_metabolomics_mechanisms",
        "汇总分析产物与已审核知识/身份表生成机制假说草稿（review_status=needs_review）。",
        "Aggregate analysis outputs and reviewed knowledge/identity tables into mechanistic hypothesis drafts (review_status=needs_review).",
        MechanismArgs,
        tool_infer_metabolomics_mechanisms,
    ),
    ToolSpec(
        "generate_scientific_report",
        "汇集差异分析、通路、机制与证据链输出中文科学报告与可追溯附表。",
        "Assemble differential analysis, pathway, mechanism, and evidence-chain outputs into a scientific report with traceable appendix tables.",
        ReportArgs,
        tool_generate_scientific_report,
    ),
    ToolSpec(
        "prepare_pathway_library",
        "下载并冻结多物种 KEGG REST 或 MetaboAnalyst 通路库快照（含 SHA-256 校验清单）。",
        "Download and freeze multi-species KEGG REST or MetaboAnalyst pathway library snapshots with a SHA-256 checksum manifest.",
        PreparePathwayLibraryArgs,
        tool_prepare_pathway_library,
    ),
    ToolSpec(
        "draft_mechanism_knowledge",
        "将 PubMed/CTD 抽取关系转换为待人工审核的 knowledge.csv 草稿（全部为 needs_review，绝不自动批准）。",
        "Convert PubMed/CTD extracted relations into a knowledge.csv draft for manual review (all needs_review, never auto-approved).",
        DraftKnowledgeArgs,
        tool_draft_mechanism_knowledge,
    ),
    ToolSpec(
        "analyze_exposome_integration",
        "计算环境污染物与内源差异代谢物/通路活性的 Spearman（或协变量偏秩）相关，并关联 CTD AOP 候选链。",
        "Compute Spearman (or covariate-adjusted partial rank) correlations between environmental contaminants and endogenous differential metabolites/pathway activity, and link CTD AOP candidate chains.",
        ExposomeIntegrationArgs,
        tool_analyze_exposome_integration,
    ),
    ToolSpec(
        "generate_metabolomics_figures",
        "无头生成发表级 300 DPI PNG 与矢量 SVG 科研图表（PCA、火山图、来源构成、KEGG 气泡图、暴露-代谢热图）。",
        "Headlessly generate publication-grade 300 DPI PNG and vector SVG figures (PCA, volcano plots, source composition, KEGG bubble plots, exposure-metabolite heatmaps).",
        GenerateFiguresArgs,
        tool_generate_metabolomics_figures,
    ),
    ToolSpec(
        "export_delivery_bundle",
        "打包报告、图表、结果表与审核日志为可追溯 ZIP 交付包（内含 MANIFEST.json SHA-256 清单）。",
        "Package reports, figures, result tables, and review logs into a traceable ZIP delivery bundle (with a MANIFEST.json SHA-256 manifest).",
        DeliveryBundleArgs,
        tool_export_delivery_bundle,
    ),
)

TOOL_REGISTRY: dict[str, ToolSpec] = {spec.name: spec for spec in TOOL_SPECS}


def run_tool(tool_name: str, arguments: dict[str, Any] | None = None) -> dict[str, object]:
    spec = TOOL_REGISTRY.get(tool_name)
    if spec is None:
        raise ValueError(_t(f"未知代谢组学工具：{tool_name}", f"Unknown metabolomics tool: {tool_name}"))
    parsed = spec.schema.model_validate(arguments or {})
    return spec.runner(parsed)
