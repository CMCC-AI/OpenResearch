"""导出 MS-DIAL 对齐面积，保留原生积分与补峰结果。"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sys
import tempfile
from pathlib import Path
from typing import Callable

import numpy as np
import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tools.msdial_native_reader import (
    SOURCE_REVISION, iter_peak_groups, read_alignment_spots, rt_minutes,
)
from tools.msdial_parser_tool import _find_header_row
from i18n import t as _t
from storage_paths import resolve_path, resolve_output_path, safe_replace
from workflow_cancellation import raise_if_cancelled

PROJECT_ROOT = Path(__file__).resolve().parents[1]
OUTPUTS_ROOT = PROJECT_ROOT / "outputs"
FILENAMES = {
    "area_matrix": "peak_area_matrix.csv",
    "baseline_area_matrix": "peak_area_above_baseline_matrix.csv",
    "quantification_status": "peak_quantification_status_matrix.csv",
    "area_audit": "peak_area_audit.csv.gz",
    "area_report": "peak_area_export_report.json",
}
AUDIT_COLUMNS = [
    "Alignment ID", "sample_id", "native_file_id", "native_peak_id", "native_master_peak_id",
    "quantification_status", "rt_left_min", "rt_top_min", "rt_right_min",
    "peak_height", "area_above_zero", "area_above_baseline", "manually_modified",
    "integration_boundary_valid",
]
STATUS_LABELS = {0: "not_detected", 1: "detected", 2: "gap_filled", 3: "gap_filled_zero_height"}
STATUS_CODES = {label: code for code, label in STATUS_LABELS.items()}


def _fingerprint(path: Path) -> dict[str, object]:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(4 * 1024 * 1024):
            digest.update(block)
    return {"path": str(path), "bytes": path.stat().st_size, "sha256": digest.hexdigest()}


def _software_metadata(run_dir: Path, alignment: Path) -> tuple[str | None, list[Path]]:
    """Read the producing version from the matching mzTab, never infer it from schema."""
    sources = [path for path in (run_dir / "method_used.txt", run_dir / "processing_manifest.json") if path.is_file()]
    mztab = alignment.with_suffix(".mzTab")
    software = None
    if mztab.is_file():
        sources.append(mztab)
        with mztab.open(encoding="utf-8-sig", errors="replace") as stream:
            for index, line in enumerate(stream):
                if line.startswith("MTD\tsoftware[1]\t"):
                    software = line.rstrip().split("\t", 2)[2]
                    break
                if index >= 100:
                    break
    return software, sources


def _output_dir(value: str | Path) -> Path:
    return resolve_output_path(value, allow_root=True)


def _resolve_alignment_sidecar(run_dir: Path, filename: str) -> Path:
    """Prefer raw_results/ (cross-volume preserved) then input/ (same-volume MS-DIAL output)."""
    for subdir in ("raw_results", "input"):
        candidate = run_dir / subdir / filename
        if candidate.is_file() and candidate.stat().st_size > 0:
            return candidate
    return run_dir / "input" / filename


def _inputs(run_dir: Path) -> tuple[Path, Path, Path, Path]:
    alignments = sorted((run_dir / "raw_results").glob("*.mdalign"))
    if len(alignments) != 1:
        raise ValueError("运行目录 raw_results/ 必须恰好包含一个 .mdalign。")
    alignment = alignments[0]
    container = _resolve_alignment_sidecar(run_dir, f"{alignment.stem}.arf2")
    properties = _resolve_alignment_sidecar(run_dir, f"{alignment.stem}_PeakProperties.arf")
    heights = run_dir / "peak_intensity_matrix.csv"
    for path in (container, properties, heights):
        if not path.is_file() or path.stat().st_size == 0:
            raise FileNotFoundError(
                f"缺少面积导出所需文件：{path}。请保留 MS-DIAL 原生对齐文件并先生成标准峰高表；"
                "只有 .mdpeak 或峰高 CSV 不能恢复对齐/补峰面积。"
            )
    return alignment, container, properties, heights


def _reference(alignment: Path, heights: Path) -> tuple[pd.DataFrame, pd.DataFrame]:
    matrix = pd.read_csv(heights, low_memory=False)
    if matrix.columns[0] != "Alignment ID" or len(matrix.columns) < 2 or matrix.empty:
        raise ValueError("峰高矩阵必须包含 Alignment ID 和样本列。")
    samples = matrix.columns[1:].tolist()
    if len(set(name.casefold() for name in samples)) != len(samples):
        raise ValueError("峰高矩阵包含重复样本名。")
    if matrix["Alignment ID"].isna().any() or matrix["Alignment ID"].duplicated().any():
        raise ValueError("峰高矩阵存在缺失或重复 Alignment ID。")
    if not pd.api.types.is_integer_dtype(matrix["Alignment ID"]):
        raise ValueError("Alignment ID 必须是整数。")
    native = pd.read_csv(
        alignment, sep="\t", skiprows=_find_header_row(alignment), low_memory=False,
        usecols=["Alignment ID", "Average Rt(min)", "Average Mz", *samples],
    ).set_index("Alignment ID")
    matrix = matrix.set_index("Alignment ID")
    if not native.index.is_unique or set(native.index) != set(matrix.index):
        raise ValueError("标准峰高表与原生 .mdalign 的特征集合不一致。")
    native = native.loc[matrix.index]
    values = matrix.to_numpy(dtype=float)
    if not np.isfinite(values).all() or (values < 0).any():
        raise ValueError("标准峰高表含缺失、负值或非有限数。")
    if not np.array_equal(values, native[samples].to_numpy(dtype=float)):
        raise ValueError("标准峰高表已改变，不再等于原生对齐峰高。")
    return matrix, native


def _sample_columns(group: list[list], samples: list[str]) -> tuple[list[int], dict[int, str]]:
    names = [peak[1] for peak in group]
    ids = [peak[0] for peak in group]
    if any(not isinstance(name, str) for name in names) or len(set(names)) != len(names):
        raise ValueError("原生对齐结果包含无效或重复样本名。")
    if any(type(file_id) is not int or file_id < 0 for file_id in ids) or len(set(ids)) != len(ids):
        raise ValueError("原生对齐结果包含无效或重复 FileID。")
    if set(names) != set(samples):
        raise ValueError("原生对齐样本与峰高矩阵不一致；不允许按位置猜测样本映射。")
    return [names.index(sample) for sample in samples], dict(zip(ids, names))


def _peak_values(peak: list) -> tuple[list[float], str, bool]:
    if type(peak[2]) is not int or type(peak[3]) is not int or peak[3] < -2:
        raise ValueError("无效的原生峰 ID。")
    try:
        height, zero, baseline = (float(peak[i]) for i in (18, 20, 21))
        times = [rt_minutes(peak[i]) for i in (14, 15, 16)]
    except (TypeError, ValueError) as exc:
        raise ValueError("原生峰记录包含无效数值或不支持的时间轴。") from exc
    if not isinstance(peak[52], bool):
        raise ValueError("无效的原生手动定量修改标记。")
    if not all(math.isfinite(value) for value in (height, zero, baseline)):
        raise ValueError("原生定量值包含非有限数。")
    if height < 0 or zero < 0:
        raise ValueError("原生峰高或零线面积为负数。")
    # Negative baseline-corrected areas are retained and reported, never clipped.
    if peak[3] >= 0:
        status = "detected"
    elif peak[3] == -2 and height > 0:
        status = "gap_filled"
    elif peak[3] == -2 and (zero != 0 or baseline != 0):
        status = "gap_filled_zero_height"
    else:
        status = "not_detected"
    if status == "not_detected" and (height != 0 or zero != 0 or baseline != 0):
        raise ValueError(f"未检出峰却存在非零定量值：FileID={peak[0]}, PeakID={peak[3]}, height={height}, zero={zero}, baseline={baseline}。")
    if not all(math.isfinite(value) for value in times):
        raise ValueError("无效积分边界。")
    boundary_valid = 0 <= times[0] <= times[1] <= times[2]
    return [*times, height, zero, baseline], status, boundary_valid


def export_peak_areas(
    run_dir: str | Path,
    output_dir: str | Path | None = None,
    *,
    overwrite: bool = False,
    progress: Callable[[str], None] | None = None,
) -> dict[str, Path]:
    """Export both native area definitions, checked against every aligned height.

    Supports the pinned LCMS 5.5 split arf2/PeakProperties schema only. Does not
    recompute peaks, match by m/z proximity, impute missing values or normalize.
    """
    raise_if_cancelled()
    notify = progress or (lambda message: None)
    source = resolve_path(run_dir)
    destination = _output_dir(output_dir if output_dir is not None else source)
    paths = {name: destination / filename for name, filename in FILENAMES.items()}
    if not overwrite and any(path.exists() for path in paths.values()):
        raise FileExistsError(_t("面积结果已存在；请使用新目录或显式 --overwrite。", "Peak-area results already exist; use a new directory or pass --overwrite explicitly."))
    alignment, container, properties, heights = _inputs(source)
    notify("读取标准峰高与原生对齐表，检查特征和样本。")
    matrix, reference = _reference(alignment, heights)
    samples = matrix.columns.tolist()
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".area_export_", dir=destination) as temporary:
        staging = Path(temporary)
        staged = {name: staging / filename for name, filename in FILENAMES.items()}
        spots = read_alignment_spots(container, staging).set_index("Alignment ID")
        if not spots.index.is_unique or set(spots.index) != set(matrix.index):
            raise ValueError("二进制对齐结果与导出表的 Alignment ID 不一致。")
        matched = spots.loc[matrix.index]
        if not np.allclose(matched.native_mz, reference["Average Mz"], atol=0.000011, rtol=0):
            raise ValueError("二进制结果与 .mdalign 的 m/z 不一致。")
        if not np.allclose(matched.native_rt, reference["Average Rt(min)"], atol=0.00051, rtol=0):
            raise ValueError("二进制结果与 .mdalign 的 RT 不一致。")
        zero_values = np.empty(matrix.shape, dtype=float)
        baseline_values = np.empty(matrix.shape, dtype=float)
        statuses = np.empty(matrix.shape, dtype=np.uint8)
        row_lookup = {identifier: row for row, identifier in enumerate(matrix.index)}
        expected_heights = matrix.to_numpy(dtype=float)
        maximum_height_error = 0.0
        invalid_boundary_count = 0
        file_mapping: dict[int, str] | None = None
        audit_rows = []
        written_header = False
        processed = 0
        ids = spots.index.tolist()
        with gzip.open(staged["area_audit"], "wt", encoding="utf-8", newline="") as audit:
            for group in iter_peak_groups(properties, staging):
                raise_if_cancelled()
                if processed >= len(ids):
                    raise ValueError("原生样本记录多于对齐特征数。")
                identifier = ids[processed]
                row = row_lookup[identifier]
                columns, mapping = _sample_columns(group, samples)
                if file_mapping is None:
                    file_mapping = mapping
                elif file_mapping != mapping:
                    raise ValueError("原生 FileID 与样本名映射在特征之间不一致。")
                for column, group_column in enumerate(columns):
                    peak = group[group_column]
                    values, status, boundary_valid = _peak_values(peak)
                    left, top, right, height, zero, baseline = values
                    error = abs(height - expected_heights[row, column])
                    if error > 0.500001:
                        raise ValueError(f"峰高交叉核验失败：Alignment ID={identifier}, sample={samples[column]}")
                    maximum_height_error = max(maximum_height_error, error)
                    if status != "not_detected" and not boundary_valid:
                        invalid_boundary_count += 1
                    zero_values[row, column] = zero
                    baseline_values[row, column] = baseline
                    statuses[row, column] = STATUS_CODES[status]
                    audit_rows.append([
                        identifier, samples[column], peak[0], peak[3], peak[2], status,
                        left, top, right, height, zero, baseline, peak[52], boundary_valid,
                    ])
                processed += 1
                if processed % 1000 == 0:
                    pd.DataFrame(audit_rows, columns=AUDIT_COLUMNS).to_csv(audit, index=False, header=not written_header)
                    written_header = True
                    audit_rows.clear()
                    if processed % 10000 == 0:
                        notify(f"已校验并读取 {processed}/{len(ids)} 个对齐特征。")
            if processed != len(ids):
                raise ValueError("原生样本记录少于对齐特征数。")
            if audit_rows:
                pd.DataFrame(audit_rows, columns=AUDIT_COLUMNS).to_csv(audit, index=False, header=not written_header)
        notify("写入两种面积矩阵、定量状态和溯源报告。")
        for key, values in (("area_matrix", zero_values), ("baseline_area_matrix", baseline_values)):
            pd.DataFrame(values, index=matrix.index, columns=samples).to_csv(staged[key], encoding="utf-8-sig")
        pd.DataFrame(statuses, index=matrix.index, columns=samples).replace(STATUS_LABELS).to_csv(
            staged["quantification_status"], encoding="utf-8-sig"
        )
        software, metadata_sources = _software_metadata(source, alignment)
        report = {
            "status": "success", "schema_version": 1,
            "reader_schema": "MS-DIAL 5.5 LCMS split MessagePack/LZ4 (5/66/53 fields)",
            "schema_source_revision": SOURCE_REVISION,
            "native_software_from_mztab": software,
            "software_version_note": "Schema revision is not proof of the producing executable version; see original run manifest/mzTab.",
            "quantification_type": "area", "area_unit": "intensity * second",
            "area_matrix_definition": "PeakAreaAboveZero: trapezoidal integral relative to zero",
            "baseline_area_matrix_definition": "PeakAreaAboveBaseline: subtract straight line joining integration endpoints",
            "normalized": False, "reintegration_performed": False,
            "imputation_performed_by_exporter": False,
            "gap_filling": "Native post-alignment values retained; gap_filled requires PeakID=-2 and height>0; gap_filled_zero_height flags nonzero area with zero height.",
            "feature_count": len(matrix), "sample_count": len(samples), "samples": samples,
            "native_file_id_mapping": file_mapping,
            "counts": {label: int((statuses == code).sum()) for code, label in STATUS_LABELS.items()},
            "negative_baseline_area_count": int((baseline_values < 0).sum()),
            "invalid_boundary_count_in_quantified_records": invalid_boundary_count,
            "validation": {
                "alignment_ids_and_sample_names": "passed", "mz_and_rt": "passed",
                "all_height_cells_checked": int(matrix.size),
                "height_absolute_tolerance": 0.500001,
                "maximum_height_absolute_difference": maximum_height_error,
                "integration_accuracy": "not assessed: export consistency is not validation of chromatographic integration",
            },
            "warnings": [
                "No chromatographic/manual integration audit was performed.",
                "Gap-filled values are not independent evidence of original peak detection.",
                "gap_filled_zero_height cells have nonzero area but zero native height; inspect chromatograms before quantitative use.",
                "Negative baseline areas are preserved; do not use them directly for log transformation.",
                "Native records with invalid integration-boundary order are retained and flagged; inspect before quantitative use.",
                "Existing QC/statistical results still use height; these area matrices are not automatically substituted.",
            ],
            "inputs": [_fingerprint(path) for path in (alignment, container, properties, heights, *metadata_sources)],
            "artifacts": {key: str(path) for key, path in paths.items()},
        }
        staged["area_report"].write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        # All decoding/validation completes before publishing any result; report is published last.
        raise_if_cancelled()
        for key, target in paths.items():
            safe_replace(staged[key], target)
    return paths


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-dir", required=True, type=Path)
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--overwrite", action="store_true")
    args = parser.parse_args()
    try:
        paths = export_peak_areas(args.run_dir, args.output_dir, overwrite=args.overwrite, progress=lambda text: print(text, flush=True))
    except (OSError, ValueError) as exc:
        print(f"面积导出失败：{exc}", file=sys.stderr)
        return 1
    print(f"面积导出完成：{paths['area_matrix']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
