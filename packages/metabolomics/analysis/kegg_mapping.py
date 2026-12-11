"""生成精确匹配的 KEGG 身份候选，供人工审核。"""
from __future__ import annotations

from dataclasses import dataclass
import re
import unicodedata

import pandas as pd

from analysis.pathway import MAPPING_COLUMNS


INCHIKEY = re.compile(r"[A-Z]{14}-[A-Z]{10}-[A-Z]")
MATCH_COLUMNS = ["match_method", "match_status", "kegg_candidates", "structure_check", "mapping_source"]
AUDIT_COLUMNS = ["candidate_id", "kegg_id", "compound_name", "reference_inchikey", "hit_basis",
                 "match_method", "match_status", "selected", "structure_check", "mapping_source"]


@dataclass
class MappingResult:
    mapping: pd.DataFrame
    audit: pd.DataFrame
    summary: dict[str, int]
    warnings: list[str]


def name_key(value: str) -> str:
    # Preserve stereochemistry, charge, isotope labels and lipid punctuation.
    return " ".join(unicodedata.normalize("NFC", value).strip().casefold().split())


def inchikey(value: str) -> str:
    return re.sub(r"^inchikey\s*=\s*", "", value.strip(), flags=re.I).upper()


def validate_reference(table: pd.DataFrame) -> pd.DataFrame:
    if not table.columns.is_unique or not {"kegg_id", "compound_name"}.issubset(table):
        raise ValueError("KEGG reference requires kegg_id and compound_name columns (one alias per row).")
    result = table.copy().fillna("")
    if "inchikey" not in result:
        result["inchikey"] = ""
    result = result[["kegg_id", "compound_name", "inchikey"]].astype(str)
    for column in result:
        result[column] = result[column].str.strip()
    result["inchikey"] = result.inchikey.map(inchikey)
    if result.empty or not result.kegg_id.str.fullmatch(r"C\d{5}").all():
        raise ValueError("KEGG reference must be nonempty and contain canonical Cxxxxx IDs.")
    if not (result.inchikey.eq("") | result.inchikey.str.fullmatch(INCHIKEY)).all():
        raise ValueError("Reference inchikey must be empty or a complete InChIKey; partial keys are not accepted.")
    if (result.compound_name.eq("") & result.inchikey.eq("")).any():
        raise ValueError("Each reference row needs a compound_name or complete inchikey.")
    if result.loc[result.inchikey.ne("")].groupby("kegg_id").inchikey.nunique().gt(1).any():
        raise ValueError("Reference has conflicting full InChIKeys for one KEGG ID.")
    return result.drop_duplicates().reset_index(drop=True)


def fill_kegg_mapping(mapping: pd.DataFrame, reference: pd.DataFrame, source: str) -> MappingResult:
    if not mapping.columns.is_unique or not set(MAPPING_COLUMNS).issubset(mapping):
        raise ValueError("Input must contain the complete compound_mapping template columns.")
    result = mapping.copy().fillna("").astype(str).reset_index(drop=True)
    if result.candidate_id.str.strip().eq("").any() or result.candidate_id.duplicated().any():
        raise ValueError("candidate_id must be nonempty and unique.")
    if not result.mapping_status.isin(["pending", "approved", "unmatched", "ambiguous", "rejected"]).all():
        raise ValueError("Unknown mapping_status.")
    for column in MATCH_COLUMNS:
        if column not in result:
            result[column] = ""
    reference = validate_reference(reference)
    reference["_name_key"] = reference.compound_name.map(name_key)
    names = reference.groupby("_name_key", sort=False).groups
    keys = reference.loc[reference.inchikey.ne("")].groupby("inchikey", sort=False).groups
    ids = reference.groupby("kegg_id", sort=False).groups
    audits, outcomes = [], []
    unknown = {"", "unknown", "unknown metabolite", "unidentified", "null", "n/a"}
    empty = reference.iloc[:0]
    for index, row in result.iterrows():
        if row.mapping_status in {"approved", "rejected"} or any(
                row[c].strip() for c in ("kegg_id", "reviewer", "reviewed_at")):
            outcomes.append("preserved")
            audits.append([row.candidate_id, row.kegg_id, "", "", "existing_mapping", "preserved",
                           "preserved", False, "not_rechecked", "existing_mapping"])
            continue
        query_name, query_key = name_key(row.candidate_name), inchikey(row.structure_id)
        full_key = INCHIKEY.fullmatch(query_key) is not None
        direct = re.fullmatch(r"(?:(?:kegg|cpd):)?(C\d{5})", row.candidate_name.strip(), flags=re.I)
        if direct:
            name_hits = reference.loc[ids.get(direct[1].upper(), [])].copy()
            name_method = "verified_kegg_id"
        else:
            name_hits = reference.loc[names.get(query_name, [])].copy() if query_name not in unknown else empty.copy()
            name_method = "exact_name"
        key_hits = reference.loc[keys.get(query_key, [])].copy() if full_key else empty.copy()
        name_ids, key_ids = set(name_hits.kegg_id), set(key_hits.kegg_id)
        conflict = bool(key_ids and name_ids and not key_ids.intersection(name_ids))
        # A supplied full key must not be silently replaced by a conflicting name.
        conflict |= bool(full_key and not key_ids and name_hits.inchikey.ne("").any())
        chosen = key_ids or name_ids
        method = "exact_inchikey" if key_ids else name_method if name_ids else "none"
        structure = "exact_full_inchikey" if key_ids else "not_verified" if query_key else "not_supplied"
        if conflict:
            chosen, method, structure = key_ids | name_ids, "identity_conflict", "conflict"
        status = "conflict" if conflict else "ambiguous" if len(chosen) > 1 else "matched" if chosen else "unmatched"
        outcomes.append(status)
        result.at[index, "mapping_status"] = "ambiguous" if status in {"conflict", "ambiguous"} else "pending" if chosen else "unmatched"
        result.at[index, "kegg_id"] = next(iter(chosen)) if status == "matched" else ""
        for column, value in zip(MATCH_COLUMNS, [method, status, "|".join(sorted(chosen)), structure, source]):
            result.at[index, column] = value
        note = (f"Automatic candidate lookup: {method}; {status}; IDs={','.join(sorted(chosen)) or 'none'}; "
                f"structure_check={structure}; {source}. Human review required.")
        result.at[index, "evidence"] = "; ".join(filter(None, [row.evidence.strip(), note]))
        hits = pd.concat([name_hits.assign(hit_basis=name_method), key_hits.assign(hit_basis="exact_inchikey")])
        if hits.empty:
            audits.append([row.candidate_id, "", "", "", "none", method, status, False, structure, source])
        else:
            for hit in hits.drop_duplicates(["kegg_id", "compound_name", "inchikey", "hit_basis"]).itertuples():
                audits.append([row.candidate_id, hit.kegg_id, hit.compound_name, hit.inchikey, hit.hit_basis,
                               method, status, status == "matched" and hit.kegg_id in chosen, structure, source])
    counts = pd.Series(outcomes, dtype=str).value_counts()
    summary = {"input_candidates": len(result), "auto_filled": int(counts.get("matched", 0)),
               **{key: int(counts.get(key, 0)) for key in ("ambiguous", "conflict", "unmatched", "preserved")},
               "pending_review": int(result.mapping_status.eq("pending").sum())}
    warnings = ["Automatic KEGG IDs are mapping candidates, not confirmed metabolite identities; approval is not automatic.",
                "Name normalization preserves stereochemistry, isotope, charge and lipid notation; no fuzzy matching."]
    if reference.inchikey.eq("").all():
        warnings.append("Reference has no InChIKeys; name matches do not verify the supplied structures.")
    if summary["conflict"] or summary["ambiguous"]:
        warnings.append("Ambiguous or conflicting candidates have no selected kegg_id; inspect kegg_candidates and matching audit.")
    return MappingResult(result, pd.DataFrame(audits, columns=AUDIT_COLUMNS), summary, warnings)
