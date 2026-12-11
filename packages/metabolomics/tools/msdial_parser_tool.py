"""解析 MS-DIAL 注释、对齐与定量结果。"""

from __future__ import annotations

from pathlib import Path
import sys
from typing import Sequence

import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from storage_paths import resolve_path


ID_COLUMN_CANDIDATES = ("Alignment ID", "AlignmentID", "Alignment Id")
ANNOTATION_COLUMN_CANDIDATES = (
    "Alignment ID",
    "Average Rt(min)",
    "Average Mz",
    "Metabolite name",
    "Adduct type",
    "MS/MS assigned",
    "Reference RT",
    "Reference m/z",
    "Formula",
    "Ontology",
    "INCHIKEY",
    "SMILES",
    "Annotation tag (VS1.0)",
    "RT matched",
    "m/z matched",
    "MS/MS matched",
    "RT similarity",
    "m/z similarity",
    "Simple dot product",
    "Weighted dot product",
    "Reverse dot product",
    "Matched peaks count",
    "Matched peaks percentage",
    "Total score",
    "Spectrum reference file name",
)


def _find_header_row(path: Path) -> int:
    """兼容不同版本在真实表头前写入说明行的情况。"""
    with path.open("r", encoding="utf-8-sig", errors="replace") as stream:
        for index, line in enumerate(stream):
            if "\t" in line and any(candidate in line for candidate in ID_COLUMN_CANDIDATES):
                return index
            if index >= 20:
                break
    raise ValueError(f"无法在 MS-DIAL 对齐文件中定位表头：{path}")


def read_alignment_table(path: str | Path) -> pd.DataFrame:
    """读取 .mdalign 对齐表。"""
    alignment_path = Path(path)
    if not alignment_path.is_file():
        raise FileNotFoundError(f"对齐结果不存在：{alignment_path}")
    header_row = _find_header_row(alignment_path)
    return pd.read_csv(alignment_path, sep="\t", skiprows=header_row, low_memory=False)


def _match_sample_columns(columns: Sequence[str], sample_names: Sequence[str]) -> list[str]:
    """按样本名识别强度列，兼容列名附带扩展名。"""
    matched: list[str] = []
    lowered_samples = {name.lower() for name in sample_names}
    for column in columns:
        normalized = Path(str(column)).stem.lower()
        if str(column).lower() in lowered_samples or normalized in lowered_samples:
            matched.append(str(column))
    if not matched:
        raise ValueError("未能从对齐表中识别样本强度列，请检查样本名和 MS-DIAL 输出。")
    return matched


def split_alignment_table(
    table: pd.DataFrame, sample_names: Sequence[str]
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """拆分特征元数据和 feature × sample 强度矩阵。"""
    id_column = next((name for name in ID_COLUMN_CANDIDATES if name in table.columns), None)
    if id_column is None:
        raise ValueError("对齐表缺少 Alignment ID。")
    sample_columns = _match_sample_columns([str(column) for column in table.columns], sample_names)
    feature_columns = [column for column in table.columns if column not in sample_columns]
    feature_table = table.loc[:, feature_columns].copy()
    intensity_matrix = table.loc[:, [id_column, *sample_columns]].copy()
    return feature_table, intensity_matrix


def build_annotation_table(table: pd.DataFrame) -> pd.DataFrame:
    """Extract MS-DIAL peak annotation columns from an alignment table."""
    columns = [column for column in ANNOTATION_COLUMN_CANDIDATES if column in table.columns]
    if not columns:
        raise ValueError("MS-DIAL alignment table does not contain annotation columns.")
    return table.loc[:, columns].copy()


def export_standard_tables(
    native_dir: str | Path, output_dir: str | Path, sample_names: Sequence[str]
) -> dict[str, Path]:
    """把 MS-DIAL 原生结果导出为项目统一 CSV。"""
    source_dir = resolve_path(native_dir)
    destination = resolve_path(output_dir)
    alignment_files = sorted(source_dir.glob("*.mdalign"))
    if not alignment_files:
        raise FileNotFoundError(f"未找到 .mdalign 文件：{source_dir}")
    if len(alignment_files) > 1:
        raise ValueError(f"发现多个 .mdalign 文件，无法确定主结果：{source_dir}")

    alignment_table = read_alignment_table(alignment_files[0])
    feature_table, intensity_matrix = split_alignment_table(alignment_table, sample_names)
    annotation_table = build_annotation_table(alignment_table)
    paths = {
        "alignment": destination / "alignment_result.csv",
        "features": destination / "feature_table.csv",
        "intensity": destination / "peak_intensity_matrix.csv",
        "annotations": destination / "peak_annotation_table.csv",
    }
    alignment_table.to_csv(paths["alignment"], index=False, encoding="utf-8-sig")
    feature_table.to_csv(paths["features"], index=False, encoding="utf-8-sig")
    intensity_matrix.to_csv(paths["intensity"], index=False, encoding="utf-8-sig")
    annotation_table.to_csv(paths["annotations"], index=False, encoding="utf-8-sig")
    return paths
