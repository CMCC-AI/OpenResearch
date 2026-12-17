"""获取 CTD 官方快照并精确筛选实体。"""
from __future__ import annotations

from datetime import datetime, timezone
import gzip
import hashlib
import json
from pathlib import Path
from typing import Iterator

import pandas as pd
import requests

from analysis.knowledge_retrieval import CTD_COLUMNS, CTDQuery, RELATION_COLUMNS, ctd_mask, normalize_ctd
from storage_paths import safe_replace
from tools.pubmed_client import SourceError


CTD_FILES = {"chemical_gene": "CTD_chem_gene_ixns.tsv.gz", "chemical_disease": "CTD_chemicals_diseases.tsv.gz"}
CTD_REPORTS = "https://ctdbase.org/reports/"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def snapshot_header(path: Path, dataset: str) -> tuple[list[str] | None, str, str]:
    """Read CTD's '# Fields:' header; also accept headered local TSV/CSV exports."""
    opener = gzip.open if path.suffix.lower() == ".gz" else open
    declared: list[str] | None = None
    report_created = ""
    separator = "," if path.name.lower().endswith((".csv", ".csv.gz")) else "\t"
    with opener(path, "rt", encoding="utf-8-sig") as handle:
        for index, line in enumerate(handle):
            if index > 200:
                raise SourceError("CTD 文件头过长或没有数据字段。")
            text = line.rstrip("\r\n")
            if text.startswith("# Report created:"):
                report_created = text.removeprefix("# Report created:").strip()
            if text.startswith("# ChemicalName\t"):
                declared = text[2:].split("\t")
            if text and not text.startswith("#"):
                if declared is None:
                    columns = pd.read_csv(path, sep=separator, comment="#", nrows=0, compression="infer").columns.tolist()
                else:
                    columns = declared
                if columns != CTD_COLUMNS[dataset]:
                    raise SourceError(f"CTD {dataset} 字段与官方模式不一致；拒绝按错误列位置解析。")
                return declared, separator, report_created
    # Official empty exports may still declare their complete schema.
    if declared == CTD_COLUMNS[dataset]:
        return declared, separator, report_created
    raise SourceError("CTD 文件为空、HTML 或缺少完整表头。")


def read_chunks(path: Path, dataset: str) -> Iterator[pd.DataFrame]:
    declared, separator, _ = snapshot_header(path, dataset)
    reader = pd.read_csv(path, sep=separator, comment="#", header=None if declared else 0,
                         names=declared, compression="infer", dtype=str, keep_default_na=False, chunksize=50000)
    with reader:
        for frame in reader:
            if not isinstance(frame.index, pd.RangeIndex) or frame.isna().any().any():
                raise SourceError("CTD 数据行列数异常。")
            yield frame


def obtain_snapshot(dataset: str, cache_dir: Path, *, refresh: bool = False, timeout: float = 45.0) -> tuple[Path, dict]:
    """Download a real gzip snapshot; a cache is reused only with a matching digest."""
    directory = cache_dir / dataset
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / CTD_FILES[dataset]
    metadata_path = directory / "snapshot_manifest.json"
    if destination.exists() and not refresh:
        if not metadata_path.is_file():
            raise SourceError("CTD 缓存缺少完成清单；请 refresh_ctd 或提供本地快照。")
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
        if metadata.get("source_url") != CTD_REPORTS + CTD_FILES[dataset] or sha256(destination) != metadata.get("sha256"):
            raise SourceError("CTD 缓存来源或 SHA-256 不一致；请 refresh_ctd。")
        snapshot_header(destination, dataset)
        return destination, {**metadata, "cache_reused": True}
    temporary = directory / (CTD_FILES[dataset] + ".partial")
    try:
        with requests.get(CTD_REPORTS + CTD_FILES[dataset], stream=True, timeout=timeout) as response:
            if response.status_code != 200:
                raise SourceError(f"CTD {dataset}: HTTP {response.status_code}")
            digest, size = hashlib.sha256(), 0
            with temporary.open("wb") as handle:
                for block in response.iter_content(1024 * 1024):
                    if not block:
                        continue
                    if size == 0 and block[:2] != b"\x1f\x8b":
                        raise SourceError("CTD 下载返回网页或非 gzip 内容，不能视为零命中。")
                    handle.write(block)
                    digest.update(block)
                    size += len(block)
            length = response.headers.get("Content-Length")
            if not size or (length and not response.headers.get("Content-Encoding") and size != int(length)):
                raise SourceError("CTD 下载长度不完整。")
            # The temporary suffix differs from .gz; validate the gzip/header before publication.
            with gzip.open(temporary, "rt", encoding="utf-8-sig") as handle:
                header = "".join(handle.readline() for _ in range(40))
            if "# ChemicalName\t" + "\t".join(CTD_COLUMNS[dataset][1:]) not in header:
                raise SourceError("CTD 下载缺少预期官方字段。")
            metadata = {"dataset": dataset, "source_url": CTD_REPORTS + CTD_FILES[dataset],
                "sha256": digest.hexdigest(), "bytes": size, "downloaded_at": datetime.now(timezone.utc).isoformat(),
                "last_modified": response.headers.get("Last-Modified", ""), "etag": response.headers.get("ETag", "")}
        safe_replace(temporary, destination)
        _, _, created = snapshot_header(destination, dataset)
        metadata["report_created"] = created
        temp_manifest = directory / "snapshot_manifest.tmp"
        try:
            temp_manifest.write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8")
            safe_replace(temp_manifest, metadata_path)
        finally:
            temp_manifest.unlink(missing_ok=True)
        return destination, {**metadata, "cache_reused": False}
    except requests.RequestException as exc:
        raise SourceError(f"CTD 下载失败：{type(exc).__name__}") from None
    finally:
        temporary.unlink(missing_ok=True)


def select_relations(path: Path, queries: list[CTDQuery], digest: str) -> dict[str, tuple[pd.DataFrame, dict]]:
    dataset = queries[0].dataset
    pieces: dict[str, list[pd.DataFrame]] = {q.query_id: [] for q in queries}
    counts = {q.query_id: 0 for q in queries}
    kept = dict(counts)
    scanned = 0
    # Scan the whole snapshot even after limits: match counts and truncation must be accurate.
    for frame in read_chunks(path, dataset):
        scanned += len(frame)
        for query in queries:
            matches = frame.loc[ctd_mask(frame, query)]
            counts[query.query_id] += len(matches)
            selected = matches.head(max(0, query.max_results - kept[query.query_id]))
            if not selected.empty:
                pieces[query.query_id].append(selected)
                kept[query.query_id] += len(selected)
    results = {}
    for query in queries:
        frames = pieces[query.query_id]
        table = normalize_ctd(pd.concat(frames, ignore_index=True), dataset, digest) if frames else pd.DataFrame(columns=RELATION_COLUMNS)
        results[query.query_id] = table, {"matched_records": counts[query.query_id], "scanned_records": scanned}
    return results
