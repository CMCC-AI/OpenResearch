"""读取 mzML 扫描元数据并审查离子模式。"""

from __future__ import annotations

import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Sequence

import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from storage_paths import resolve_path
from workflow_cancellation import raise_if_cancelled


AUDIT_COLUMNS = [
    "input_file", "file_polarity", "filename_polarity", "spectrum_count",
    "ms1_pos", "ms1_neg", "ms2_pos", "ms2_neg", "unknown_polarity_count",
    "invalid_spectrum_count", "status", "message",
]


def _filename_polarity(path: Path) -> str:
    tokens = re.findall(r"(?:^|[_.-])(POSITIVE|NEGATIVE|POS|NEG)(?=$|[_.-])", path.stem.upper())
    modes = {"pos" if value.startswith("POS") else "neg" for value in tokens}
    return next(iter(modes)) if len(modes) == 1 else "mixed" if modes else "unknown"


def inspect_mzml_polarity(value: str | Path) -> dict[str, object]:
    """Count every spectrum's MS level and polarity, retaining at most one spectrum XML tree."""
    path = resolve_path(value)
    row: dict[str, object] = dict.fromkeys(AUDIT_COLUMNS, 0)
    row.update(input_file=str(path), file_polarity="unknown", filename_polarity=_filename_polarity(path),
               status="invalid", message="")
    if path.suffix.lower() != ".mzml" or not path.is_file() or path.stat().st_size == 0:
        raise ValueError(f"mzML 文件不存在、为空或扩展名无效：{path}")
    groups: dict[str, list[tuple[str, str]]] = {}
    stack: list[ET.Element] = []
    with path.open("rb") as stream:
        for event, element in ET.iterparse(stream, events=("start", "end")):
            if event == "end" and element.tag.rsplit("}", 1)[-1] == "spectrum":
                raise_if_cancelled()
            tag = element.tag.rsplit("}", 1)[-1]
            if event == "start":
                if not stack and tag not in {"mzML", "indexedmzML"}:
                    raise ValueError(f"不是 mzML XML：{path}")
                stack.append(element)
                continue
            if tag in {"referenceableParamGroup", "spectrum"}:
                params = [(item.get("accession", ""), item.get("value", ""))
                          for item in element.iter() if item.tag.rsplit("}", 1)[-1] == "cvParam"]
                for item in element.iter():
                    if item.tag.rsplit("}", 1)[-1] == "referenceableParamGroupRef":
                        params.extend(groups.get(item.get("ref", ""), []))
                if tag == "referenceableParamGroup":
                    groups[element.get("id", "")] = params
                else:
                    row["spectrum_count"] += 1
                    levels = {v for key, v in params if key == "MS:1000511"}
                    modes = {key for key, _ in params if key in {"MS:1000130", "MS:1000129"}}
                    if len(levels) != 1 or next(iter(levels), "") not in {"1", "2"}:
                        row["invalid_spectrum_count"] += 1
                    if len(modes) != 1:
                        row["unknown_polarity_count"] += 1
                    elif len(levels) == 1 and next(iter(levels)) in {"1", "2"}:
                        mode = "pos" if "MS:1000130" in modes else "neg"
                        row[f"ms{next(iter(levels))}_{mode}"] += 1
                if len(stack) > 1:
                    stack[-2].remove(element)
                element.clear()
            stack.pop()
    modes = {mode for mode in ("pos", "neg") if row[f"ms1_{mode}"] or row[f"ms2_{mode}"]}
    row["file_polarity"] = next(iter(modes)) if len(modes) == 1 else "mixed" if modes else "unknown"
    problems = []
    if not row["ms1_pos"] and not row["ms1_neg"]:
        problems.append("没有带有效离子模式的 MS1 扫描")
    if row["invalid_spectrum_count"] or row["unknown_polarity_count"]:
        problems.append("存在缺少或冲突的 MS level / 扫描离子模式")
    if row["file_polarity"] == "mixed":
        problems.append("单个 mzML 含正负两种扫描，需先按模式拆分文件")
    if row["filename_polarity"] == "mixed" or (
        row["filename_polarity"] in {"pos", "neg"}
        and row["filename_polarity"] != row["file_polarity"]
    ):
        problems.append("文件名离子模式与内部扫描标记不一致")
    row.update(status="invalid" if problems else "valid", message="；".join(problems))
    return row


def audit_mzml_files(files: Sequence[str | Path]) -> pd.DataFrame:
    """Keep invalid files in the audit rather than silently dropping them from a partition."""
    rows = []
    for value in files:
        try:
            row = inspect_mzml_polarity(value)
        except (ET.ParseError, OSError, ValueError) as exc:
            row = dict.fromkeys(AUDIT_COLUMNS, 0)
            row.update(input_file=str(resolve_path(value)), file_polarity="unknown",
                       filename_polarity=_filename_polarity(Path(value)), status="invalid", message=str(exc))
        rows.append(row)
    return pd.DataFrame(rows, columns=AUDIT_COLUMNS)


def partition_mzml_files(audit: pd.DataFrame) -> dict[str, list[str]]:
    return {mode: audit.loc[audit.status.eq("valid") & audit.file_polarity.eq(mode), "input_file"].tolist()
            for mode in ("pos", "neg")}


def require_mzml_polarity(audit: pd.DataFrame, polarity: str) -> None:
    """An explicit input list must be wholly compatible; never quietly select a subset."""
    if polarity not in {"pos", "neg"}:
        raise ValueError("离子模式必须为 pos 或 neg。")
    if audit.empty:
        raise ValueError(f"没有可供 {polarity} 模式处理的 mzML 文件。")
    bad = audit.loc[~audit.status.eq("valid") | ~audit.file_polarity.eq(polarity)]
    if not bad.empty:
        details = [f"{Path(row.input_file).name}: {row.message or '实际扫描模式为 ' + row.file_polarity}"
                   for row in bad.head(5).itertuples(index=False)]
        raise ValueError(f"mzML 离子模式校验失败（请求 {polarity}，不兼容 {len(bad)}/{len(audit)} 个）："
                         + "；".join(details) + "。请使用按模式拆分后的精确文件列表。")
