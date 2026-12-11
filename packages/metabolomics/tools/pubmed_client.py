"""调用 NCBI 官方接口获取 PubMed 记录与摘要。"""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import time
import xml.etree.ElementTree as ET

import pandas as pd
import requests

from analysis.knowledge_retrieval import ARTICLE_COLUMNS, PubMedQuery


BASE_URL = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/"


class SourceError(ValueError):
    """A source failed; this never means that the search had zero matches."""


def xml_text(node: ET.Element | None) -> str:
    return "" if node is None else "".join(node.itertext()).strip()


def parse_articles(content: bytes) -> pd.DataFrame:
    try:
        root = ET.fromstring(content)
    except ET.ParseError as exc:
        raise SourceError("PubMed EFetch 未返回有效 XML。") from exc
    if root.tag != "PubmedArticleSet" or root.find(".//ERROR") is not None:
        raise SourceError("PubMed EFetch 返回错误或未知 XML 类型。")
    rows = []
    for item in root:
        if item.tag not in {"PubmedArticle", "PubmedBookArticle"}:
            raise SourceError(f"PubMed 未支持的记录类型：{item.tag}")
        book = item.tag == "PubmedBookArticle"
        citation = item.find("BookDocument" if book else "MedlineCitation")
        article = citation if book else item.find("MedlineCitation/Article")
        if citation is None or article is None:
            raise SourceError("PubMed 记录缺少文献节点。")
        pmid = xml_text(citation.find("PMID"))
        if not pmid.isdigit():
            raise SourceError("PubMed PMID 缺失或无效。")
        ids = {node.get("IdType"): xml_text(node) for node in
               item.findall(("PubmedBookData" if book else "PubmedData") + "/ArticleIdList/ArticleId")}
        abstract = []
        for node in article.findall("Abstract/AbstractText"):
            if not xml_text(node):
                continue
            label = node.get("Label", "")
            abstract.append((label + ": " if label else "") + xml_text(node))
        date = article.find("Book/PubDate" if book else "Journal/JournalIssue/PubDate")
        date_text = " ".join(xml_text(child) for child in date) if date is not None else ""
        year_match = re.search(r"\b(?:18|19|20|21)\d{2}\b", date_text)
        authors = []
        for author in article.findall("AuthorList/Author"):
            authors.append(xml_text(author.find("CollectiveName")) or " ".join(filter(None, [
                xml_text(author.find("LastName")), xml_text(author.find("ForeName")) or xml_text(author.find("Initials"))])))
        flags = [node.get("RefType", "") for node in item.findall(".//CommentsCorrections")]
        types = [xml_text(node) for node in item.findall(".//PublicationType")]
        title = xml_text(article.find("ArticleTitle"))
        if not title:
            raise SourceError(f"PubMed {pmid} 缺少标题。")
        rows.append(dict(zip(ARTICLE_COLUMNS, [pmid, ids.get("doi", ""), ids.get("pmc", ""), title,
            "; ".join(authors), xml_text(article.find("Book/BookTitle" if book else "Journal/Title")),
            date_text, year_match[0] if year_match else "", "\n".join(abstract), "|".join(types),
            "|".join(filter(None, flags)), "abstract_available" if any(abstract) else "metadata_only",
            f"https://pubmed.ncbi.nlm.nih.gov/{pmid}/"])))
    frame = pd.DataFrame(rows, columns=ARTICLE_COLUMNS)
    if frame.pmid.duplicated().any():
        raise SourceError("PubMed EFetch 返回重复 PMID。")
    return frame


class PubMedClient:
    """Small synchronous client with per-request provenance and bounded retries."""

    def __init__(self, raw_dir: Path, timeout: float = 45.0, retries: int = 2) -> None:
        self.raw_dir = raw_dir
        raw_dir.mkdir(parents=True, exist_ok=True)
        self.timeout, self.retries = timeout, retries
        self.session = requests.Session()
        self.last_request = 0.0
        self.requests: list[dict] = []

    def close(self) -> None:
        self.session.close()

    def _request(self, endpoint: str, parameters: dict, label: str) -> bytes:
        public = {"db": "pubmed", **parameters}
        params = {**public, "tool": "MetabolomicsAgent"}
        for name, variable in (("api_key", "NCBI_API_KEY"), ("email", "NCBI_EMAIL")):
            if os.environ.get(variable, "").strip():
                params[name] = os.environ[variable].strip()
        for attempt in range(self.retries + 1):
            # <= 2.5 req/s, including failed requests, independent of optional API key.
            time.sleep(max(0.0, .4 - (time.monotonic() - self.last_request)))
            self.last_request = time.monotonic()
            entry = {"endpoint": BASE_URL + endpoint, "parameters": public, "attempt": attempt + 1,
                     "requested_at": datetime.now(timezone.utc).isoformat()}
            self.requests.append(entry)
            try:
                response = self.session.get(BASE_URL + endpoint, params=params, timeout=self.timeout)
                entry["http_status"] = response.status_code
                content = response.content
                response.close()
                if response.status_code != 200:
                    if response.status_code == 429 or response.status_code >= 500:
                        if attempt < self.retries:
                            time.sleep(min(2 ** attempt, 8))
                            continue
                    raise SourceError(f"PubMed {endpoint}: HTTP {response.status_code}")
                name = f"{label}_{len(self.requests):04d}." + ("json" if endpoint == "esearch.fcgi" else "xml")
                (self.raw_dir / name).write_bytes(content)
                entry.update(raw_file=name, sha256=hashlib.sha256(content).hexdigest(), bytes=len(content))
                return content
            except requests.RequestException as exc:
                entry["error_type"] = type(exc).__name__
                if attempt == self.retries:
                    raise SourceError(f"PubMed {endpoint} 网络请求失败：{type(exc).__name__}") from None
                time.sleep(min(2 ** attempt, 8))
        raise SourceError("PubMed 请求未完成。")

    def fetch(self, pmids: list[str], label: str) -> pd.DataFrame:
        frames = []
        for offset in range(0, len(pmids), 100):
            batch = pmids[offset:offset + 100]
            content = self._request("efetch.fcgi", {"id": ",".join(batch), "retmode": "xml"}, label)
            frame = parse_articles(content)
            if set(frame.pmid) != set(batch):
                raise SourceError("PubMed EFetch 未完整返回请求的 PMID；不作为完整检索结果。")
            frames.append(frame)
        return pd.concat(frames, ignore_index=True) if frames else pd.DataFrame(columns=ARTICLE_COLUMNS)

    def search(self, query: PubMedQuery) -> tuple[pd.DataFrame, dict]:
        # The input cap is 1000, below ESearch's 10000 UID limit. Fix the entire
        # selected PMID set in one response: independently reranking relevance
        # pages with different retmax can return overlapping records.
        content = self._request("esearch.fcgi", {"term": query.term, "retmode": "json", "sort": query.sort,
                                "retstart": 0, "retmax": query.max_results}, query.query_id)
        try:
            payload = json.loads(content)
            data = payload["esearchresult"]
            if not isinstance(data, dict):
                raise ValueError("Invalid ESearch result object")
            errors = data.get("errorlist", {})
            if not isinstance(errors, dict) or payload.get("error") or data.get("ERROR") or errors.get("fieldsnotfound"):
                raise ValueError("ESearch error")
            total = int(data["count"])
            if total < 0 or int(data.get("retstart", 0)) != 0:
                raise ValueError("Invalid ESearch count/offset")
            ids = data["idlist"]
            if not isinstance(ids, list) or any(not isinstance(pmid, str) or not pmid.isdigit() for pmid in ids):
                raise ValueError("Invalid PMID list")
            if len(ids) != min(total, query.max_results) or len(set(ids)) != len(ids):
                raise ValueError("Incomplete or duplicate ESearch result set")
            translation = data.get("querytranslation", "")
            message = json.dumps({k: data[k] for k in ("warninglist", "errorlist") if k in data}, ensure_ascii=False)
        except (ValueError, KeyError, TypeError) as exc:
            raise SourceError(f"PubMed ESearch 响应无效或 PMID 集合不完整：{exc}") from None
        frame = self.fetch(ids, query.query_id)
        return frame, {"matched_records": total, "query_translation": translation, "message": "" if message == "{}" else message}
