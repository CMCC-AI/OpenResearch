"""抽取有来源的关系，文本实体不视为确认身份。"""
from __future__ import annotations

import json
from typing import Literal

import pandas as pd
from pydantic import Field

from analysis.knowledge_retrieval import InputModel, stable_id


EntityType = Literal["compound", "gene", "pathway", "process", "disease", "phenotype"]
Predicate = Literal["increases", "decreases", "affects", "associated_with", "participates_in", "marker_of", "therapeutic_relation"]
ENTITY_COLUMNS = ["entity_id", "entity_type", "entity_name", "identity_status"]
RELATION_COLUMNS = ["relation_id", "subject_id", "subject_type", "subject_name", "predicate", "object_id", "object_type", "object_name",
                    "assertion", "target_direction", "organism", "organism_id", "tissue", "dose", "duration", "study_design",
                    "interaction", "interaction_actions", "inference_gene_symbol", "inference_score",
                    "origin", "source_scope", "direct_evidence", "review_status"]
EVIDENCE_COLUMNS = ["evidence_id", "relation_id", "source_id", "reference_ids", "source_locator", "evidence_text", "source_sha256", "publication_flags"]
STATUS_COLUMNS = ["source_id", "status", "relation_count", "message"]


class AbstractRelation(InputModel):
    subject_text: str = Field(min_length=1, max_length=250)
    subject_type: EntityType
    predicate: Predicate
    object_text: str = Field(min_length=1, max_length=250)
    object_type: EntityType
    assertion: Literal["affirmed", "negated", "no_effect", "speculative"]
    target_direction: Literal["up", "down", "unknown", "not_applicable"] = "unknown"
    organism: str = ""
    tissue: str = ""
    dose: str = ""
    duration: str = ""
    study_design: str = ""
    evidence_quote: str = Field(min_length=1, max_length=5000)


class AbstractRelations(InputModel):
    relations: list[AbstractRelation] = Field(max_length=50)


class EntityRegistry:
    def __init__(self, catalog: pd.DataFrame | None = None):
        self.aliases: dict[tuple[str, str], set[str]] = {}
        self.entities: dict[str, dict] = {}
        if catalog is not None:
            required = {"entity_id", "entity_type", "entity_name"}
            if not required.issubset(catalog):
                raise ValueError("实体表需要 entity_id/entity_type/entity_name。")
            for row in catalog.to_dict("records"):
                self.register(row["entity_id"], row["entity_type"], row["entity_name"])

    def register(self, identifier: str, kind: str, name: str) -> None:
        if not identifier or not name or kind not in EntityType.__args__:
            raise ValueError("实体 ID/名称/类型无效。")
        if identifier in self.entities and self.entities[identifier]["entity_type"] != kind:
            raise ValueError("同一实体 ID 对应不同实体类型。")
        self.entities.setdefault(identifier, dict(zip(ENTITY_COLUMNS, [identifier, kind, name, "text_only" if identifier.startswith("TEXT:") else "source_identifier"])))
        self.aliases.setdefault((kind, name.casefold()), set()).add(identifier)

    def resolve(self, kind: str, text: str) -> str:
        possible = self.aliases.get((kind, text.casefold()), set())
        if len(possible) == 1:
            return next(iter(possible))
        identifier = "TEXT:" + stable_id(kind + ":", text.casefold())
        self.register(identifier, kind, text)
        if len(possible) > 1:
            self.entities[identifier]["identity_status"] = "ambiguous"
        return identifier


def assemble_relation(registry: EntityRegistry, subject: tuple[str, str, str], predicate: str, object_: tuple[str, str, str],
                      *, assertion: str = "affirmed", direction: str = "unknown", context: dict | None = None,
                      origin: str, scope: str, direct_evidence: str = "") -> dict:
    sid, skind, sname = subject
    oid, okind, oname = object_
    registry.register(sid, skind, sname)
    registry.register(oid, okind, oname)
    context = context or {}
    row = dict(zip(RELATION_COLUMNS[1:], [sid, skind, sname, predicate, oid, okind, oname, assertion, direction,
        *[context.get(key, "") for key in ("organism", "organism_id", "tissue", "dose", "duration", "study_design")],
        *[context.get(key, "") for key in ("interaction", "interaction_actions", "inference_gene_symbol", "inference_score")],
        origin, scope, direct_evidence, "needs_review"]))
    return {"relation_id": stable_id("REL", row), **row}


def abstract_relation(draft: AbstractRelation, article: dict, registry: EntityRegistry) -> tuple[dict, dict]:
    text, quote = article["abstract"], draft.evidence_quote
    if quote not in text:
        raise ValueError("抽取证据片段不在原始摘要中。")
    for entity in (draft.subject_text, draft.object_text):
        if entity.casefold() not in quote.casefold():
            raise ValueError("实体名称未出现在该证据片段中。")
    for key in ("organism", "tissue", "dose", "duration", "study_design"):
        value = getattr(draft, key)
        if value and value.casefold() not in text.casefold():
            raise ValueError(f"{key} 条件不在摘要原文中；未知时应留空。")
    if (draft.predicate == "increases" and draft.target_direction not in {"up", "unknown"}) or (draft.predicate == "decreases" and draft.target_direction not in {"down", "unknown"}):
        raise ValueError("关系与方向字段冲突。")
    row = assemble_relation(registry, (registry.resolve(draft.subject_type, draft.subject_text), draft.subject_type, draft.subject_text),
        draft.predicate, (registry.resolve(draft.object_type, draft.object_text), draft.object_type, draft.object_text),
        assertion=draft.assertion, direction=draft.target_direction, context=draft.model_dump(), origin="abstract_extracted", scope="abstract_only")
    start = text.index(quote)
    source = "PMID:" + article["pmid"]
    from hashlib import sha256
    evidence = dict(zip(EVIDENCE_COLUMNS, [stable_id("EV", [row["relation_id"], source, quote]), row["relation_id"], source,
        json.dumps([source]), f"abstract_chars:{start}:{start + len(quote)}", quote, sha256(text.encode()).hexdigest(),
        "|".join(filter(None, [article.get("publication_flags", ""), article.get("publication_types", "")]))]))
    return row, evidence


def ctd_relation(raw: dict, registry: EntityRegistry) -> tuple[dict, dict]:
    disease = raw["dataset"] == "chemical_disease"
    predicate = "ctd_interaction"
    if disease:
        therapeutic = "therapeutic" in {part.strip().casefold() for part in raw["direct_evidence"].split("|")}
        predicate = "inferred_association" if raw["evidence_type"] == "inferred" else "therapeutic_relation" if therapeutic else "ctd_disease_association"
    obj = (raw["disease_id"], "disease", raw["disease_name"]) if disease else (raw["gene_id"], "gene", raw["gene_symbol"])
    row = assemble_relation(registry, (raw["chemical_id"], "compound", raw["chemical_name"]), predicate, obj,
        context=raw, origin="ctd_" + raw["evidence_type"], scope="database_record", direct_evidence=raw["direct_evidence"])
    refs = ["PMID:" + p for p in raw["pubmed_ids"].split("|") if p]
    quote = raw["source_record"]
    evidence = dict(zip(EVIDENCE_COLUMNS, [stable_id("EV", [row["relation_id"], raw["relation_id"]]), row["relation_id"],
        "CTD:" + raw["relation_id"], json.dumps(refs), raw["source_url"], quote, raw["source_sha256"], ""]))
    return row, evidence
