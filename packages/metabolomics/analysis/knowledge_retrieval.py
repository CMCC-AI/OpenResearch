"""PubMed 和 CTD 检索的数据规范与表格处理。"""
from __future__ import annotations

import hashlib
import json
import re
from typing import Literal

import pandas as pd
from pydantic import BaseModel, ConfigDict, Field, model_validator


Dataset = Literal["chemical_gene", "chemical_disease"]
CTD_COLUMNS = {
    "chemical_gene": ["ChemicalName", "ChemicalID", "CasRN", "GeneSymbol", "GeneID", "GeneForms",
                      "Organism", "OrganismID", "Interaction", "InteractionActions", "PubMedIDs"],
    "chemical_disease": ["ChemicalName", "ChemicalID", "CasRN", "DiseaseName", "DiseaseID",
                         "DirectEvidence", "InferenceGeneSymbol", "InferenceScore", "OmimIDs", "PubMedIDs"],
}
ARTICLE_COLUMNS = ["pmid", "doi", "pmcid", "title", "authors", "journal", "publication_date", "year",
                   "abstract", "publication_types", "publication_flags", "content_status", "url"]
RELATION_COLUMNS = ["relation_id", "dataset", "chemical_id", "chemical_name", "cas_rn", "gene_id",
                    "gene_symbol", "gene_forms", "organism", "organism_id", "disease_id", "disease_name",
                    "interaction", "interaction_actions", "direct_evidence", "evidence_type",
                    "inference_gene_symbol", "inference_score", "omim_ids", "pubmed_ids", "source_url",
                    "source_sha256", "source_record", "review_status"]
STATUS_COLUMNS = ["query_id", "source", "status", "matched_records", "returned_records", "truncated",
                  "query_translation", "message"]


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class PubMedQuery(InputModel):
    query_id: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]*$")
    term: str = Field(min_length=1, max_length=12000)
    max_results: int = Field(default=20, ge=1, le=1000, strict=True)
    sort: Literal["relevance", "pub_date"] = "relevance"


class CTDQuery(InputModel):
    query_id: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]*$")
    dataset: Dataset
    chemical_terms: list[str] = Field(default_factory=list, max_length=100)
    gene_terms: list[str] = Field(default_factory=list, max_length=100)
    disease_terms: list[str] = Field(default_factory=list, max_length=100)
    organism_ids: list[str] = Field(default_factory=list, max_length=100)
    evidence_filter: Literal["all", "curated", "inferred"] = "all"
    max_results: int = Field(default=1000, ge=1, le=100000, strict=True)

    @model_validator(mode="after")
    def validate_filters(self) -> CTDQuery:
        fields = (self.chemical_terms, self.gene_terms, self.disease_terms, self.organism_ids)
        if not any(fields):
            raise ValueError("CTD 查询至少提供一项精确实体/物种筛选。")
        if any(not value.strip() for values in fields for value in values):
            raise ValueError("CTD 筛选项不得为空。")
        if self.dataset == "chemical_gene" and self.disease_terms:
            raise ValueError("chemical_gene 不含 disease_terms。")
        if self.dataset == "chemical_disease" and (self.gene_terms or self.organism_ids):
            raise ValueError("chemical_disease 不含基因筛选或物种信息；推断中介不等于实验基因。")
        if any(not value.isdigit() for value in self.organism_ids):
            raise ValueError("organism_ids 必须是 NCBI taxonomy 数字 ID。")
        return self


class RetrievalInput(InputModel):
    schema_version: Literal[1] = 1
    pubmed_queries: list[PubMedQuery] = Field(default_factory=list, max_length=30)
    ctd_queries: list[CTDQuery] = Field(default_factory=list, max_length=30)
    ctd_local_files: dict[Dataset, str] = Field(default_factory=dict)
    fetch_ctd_references: bool = False
    max_ctd_references: int = Field(default=50, ge=1, le=1000, strict=True)
    execution_mode: Literal["online", "local_mock_csv"] = "online"
    pubmed_mock_csv: str | None = None

    @model_validator(mode="after")
    def validate_sources(self) -> RetrievalInput:
        if not self.pubmed_queries and not self.ctd_queries:
            raise ValueError("至少提供一项 PubMed 或 CTD 查询。")
        ids = [q.query_id for q in [*self.pubmed_queries, *self.ctd_queries]]
        if len(set(ids)) != len(ids) or "ctd_references" in ids:
            raise ValueError("query_id 必须唯一，且不能使用保留 ID ctd_references。")
        datasets = {q.dataset for q in self.ctd_queries}
        if set(self.ctd_local_files) - datasets:
            raise ValueError("ctd_local_files 包含未查询的数据集。")
        if self.execution_mode == "online" and self.pubmed_mock_csv:
            raise ValueError("在线模式不得混入 PubMed mock CSV。")
        if self.execution_mode == "local_mock_csv":
            if (self.pubmed_queries or self.fetch_ctd_references) and not self.pubmed_mock_csv:
                raise ValueError("离线 mock 模式需提供 pubmed_mock_csv。")
            if datasets - set(self.ctd_local_files):
                raise ValueError("离线 mock 模式必须提供全部 CTD 本地 CSV，不会调用网络。")
        return self


def stable_id(prefix: str, value: object) -> str:
    return prefix + hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:24]


def split_pmids(value: str) -> list[str]:
    values = [v.strip() for v in value.split("|") if v.strip()]
    if any(not v.isdigit() for v in values):
        raise ValueError("CTD PubMedIDs 含非数字条目。")
    return list(dict.fromkeys(values))


def _matches(frame: pd.DataFrame, terms: list[str], columns: list[str], prefix: str = "") -> pd.Series:
    normalized = {re.sub(rf"^{prefix}:", "", t.strip(), flags=re.I).casefold() if prefix else t.strip().casefold()
                  for t in terms}
    mask = pd.Series(False, index=frame.index)
    for column in columns:
        values = frame[column].astype(str).str.strip()
        if prefix:
            values = values.str.replace(rf"(?i)^{prefix}:", "", regex=True)
        mask |= values.str.casefold().isin(normalized)
    return mask


def ctd_mask(frame: pd.DataFrame, query: CTDQuery) -> pd.Series:
    mask = pd.Series(True, index=frame.index)
    if query.chemical_terms:
        mask &= _matches(frame, query.chemical_terms, ["ChemicalID", "ChemicalName", "CasRN"], "MESH")
    if query.gene_terms:
        mask &= _matches(frame, query.gene_terms, ["GeneID", "GeneSymbol"], "NCBIGene")
    if query.disease_terms:
        # Disease namespaces are significant: OMIM:123 is not MESH:123.
        mask &= _matches(frame, query.disease_terms, ["DiseaseID", "DiseaseName"])
    if query.organism_ids:
        mask &= frame.OrganismID.isin(query.organism_ids)
    curated = pd.Series(True, index=frame.index) if query.dataset == "chemical_gene" else frame.DirectEvidence.str.strip().ne("")
    if query.evidence_filter != "all":
        mask &= curated if query.evidence_filter == "curated" else ~curated
    return mask


def normalize_ctd(frame: pd.DataFrame, dataset: str, source_sha256: str) -> pd.DataFrame:
    rows = []
    for raw in frame.to_dict(orient="records"):
        record = {key: str(raw[key]) for key in CTD_COLUMNS[dataset]}
        if not record["ChemicalID"] or not record["ChemicalName"]:
            raise ValueError("CTD 化学物 ID/名称缺失。")
        if dataset == "chemical_gene" and (not record["GeneID"].isdigit() or not record["GeneSymbol"]):
            raise ValueError("CTD GeneID/GeneSymbol 无效。")
        if dataset == "chemical_disease" and not record["DiseaseID"]:
            raise ValueError("CTD DiseaseID 缺失。")
        pmids = split_pmids(record["PubMedIDs"])
        direct = record.get("DirectEvidence", "")
        rows.append({"relation_id": stable_id("CTD", [dataset, record]), "dataset": dataset,
            "chemical_id": "MESH:" + re.sub(r"(?i)^MESH:", "", record["ChemicalID"]),
            "chemical_name": record["ChemicalName"], "cas_rn": record["CasRN"],
            "gene_id": "NCBIGene:" + record["GeneID"] if "GeneID" in record else "",
            "gene_symbol": record.get("GeneSymbol", ""), "gene_forms": record.get("GeneForms", ""),
            "organism": record.get("Organism", ""), "organism_id": record.get("OrganismID", ""),
            "disease_id": record.get("DiseaseID", ""), "disease_name": record.get("DiseaseName", ""),
            "interaction": record.get("Interaction", ""), "interaction_actions": record.get("InteractionActions", ""),
            "direct_evidence": direct, "evidence_type": "curated" if dataset == "chemical_gene" or direct.strip() else "inferred",
            "inference_gene_symbol": record.get("InferenceGeneSymbol", ""), "inference_score": record.get("InferenceScore", ""),
            "omim_ids": record.get("OmimIDs", ""), "pubmed_ids": "|".join(pmids),
            "source_url": "https://ctdbase.org/detail.go?type=chem&acc=" + record["ChemicalID"],
            "source_sha256": source_sha256, "source_record": json.dumps(record, ensure_ascii=False, sort_keys=True),
            "review_status": "needs_review"})
    return pd.DataFrame(rows, columns=RELATION_COLUMNS)
