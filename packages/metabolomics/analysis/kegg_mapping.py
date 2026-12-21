"""生成精确匹配的 KEGG 身份候选，供人工审核。"""
from __future__ import annotations

from dataclasses import dataclass
import re
import unicodedata

import pandas as pd

from analysis.pathway import MAPPING_COLUMNS


INCHIKEY = re.compile(r"[A-Z]{14}-[A-Z]{10}-[A-Z]")
INCHIKEY_CONNECTIVITY = re.compile(r"^[A-Z]{14}$")
SALT_OR_ADDUCT_SUFFIX_RE = re.compile(
    r"(?:\s+(?:dihydrochloride|hydrochloride|hcl|disodium salt|sodium salt|potassium salt|acetate salt|trifluoroacetate|sulfate salt|hemisulfate)"
    r"|\s*\[M[+-][^]]*\][+-]?"
    r"|\s*\((?:pos|neg|positive|negative)\))$",
    flags=re.IGNORECASE,
)
MSDIAL_PREFIX_RE = re.compile(
    r"^(?:low\s*score|no\s*ms2|no\s*ms/ms|without\s*ms2|w/o\s*ms2|ms1\s*match|likely|putative)\s*:\s*",
    flags=re.IGNORECASE,
)
MSDIAL_TRAILING_TOKEN_RE = re.compile(
    r"^(?:CE\d+|MS\d*|Pos|Neg|(?:InChIKey|RT|MZ|m/z)\s*[:=].*|[A-Z]{14}-[A-Z]{10}-[A-Z])$",
    flags=re.IGNORECASE,
)
STEREO_PREFIX_RE = re.compile(r"^(?:[dl]-|dl-|\([rs]\)-|\(\+/-\)-)", flags=re.IGNORECASE)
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


def parse_msdial_candidate(raw_name: str, raw_structure_id: str) -> tuple[str, str, bool]:
    """Strip non-chemical MS-DIAL prefixes/metadata and recover inline InChIKey."""
    text = unicodedata.normalize("NFC", raw_name).strip()
    cleaned = text
    while True:
        updated = MSDIAL_PREFIX_RE.sub("", cleaned).strip()
        if updated == cleaned:
            break
        cleaned = updated
    recovered_key = inchikey(raw_structure_id)
    if INCHIKEY.fullmatch(recovered_key) is None:
        key_match = INCHIKEY.search(text.upper())
        if key_match:
            recovered_key = key_match.group(0)
    parts = [part.strip() for part in cleaned.split(";")]
    kept: list[str] = []
    for part in parts:
        if not part or MSDIAL_TRAILING_TOKEN_RE.fullmatch(part):
            if kept:
                break
            continue
        kept.append(part)
    stripped_name = "; ".join(kept).strip() if kept else cleaned
    was_cleaned = name_key(stripped_name) != name_key(text)
    return stripped_name, recovered_key, was_cleaned


def inchikey(value: str) -> str:
    return re.sub(r"^inchikey\s*=\s*", "", value.strip(), flags=re.I).upper()


def inchikey_connectivity(value: str) -> str:
    """Return the 14-char connectivity block of a valid full InChIKey."""
    key = inchikey(value)
    if INCHIKEY.fullmatch(key):
        return key[:14]
    return ""


def strip_salt_or_adduct(name: str) -> str:
    """Strip common non-structural salt/adduct suffixes without fuzzy matching."""
    cleaned = unicodedata.normalize("NFC", name).strip()
    while True:
        updated = SALT_OR_ADDUCT_SUFFIX_RE.sub("", cleaned).strip()
        if updated == cleaned:
            break
        cleaned = updated
    return cleaned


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


def fill_kegg_mapping(
    mapping: pd.DataFrame,
    reference: pd.DataFrame,
    source: str,
    *,
    preferred_kegg_ids: set[str] | None = None,
) -> MappingResult:
    if not mapping.columns.is_unique or not set(MAPPING_COLUMNS).issubset(mapping):
        raise ValueError("Input must contain the complete compound_mapping template columns.")
    result = mapping.copy().fillna("").astype(str).reset_index(drop=True)
    if result.candidate_id.str.strip().eq("").any() or result.candidate_id.duplicated().any():
        raise ValueError("candidate_id must be nonempty and unique.")
    if not result.mapping_status.isin(["pending", "approved", "unmatched", "ambiguous", "rejected", "excluded"]).all():
        raise ValueError("Unknown mapping_status.")
    for column in MATCH_COLUMNS:
        if column not in result:
            result[column] = ""
    reference = validate_reference(reference)
    reference["_name_key"] = reference.compound_name.map(name_key)
    reference["_conn_key"] = reference.inchikey.map(inchikey_connectivity)
    names = reference.groupby("_name_key", sort=False).groups
    keys = reference.loc[reference.inchikey.ne("")].groupby("inchikey", sort=False).groups
    conn_keys = reference.loc[reference._conn_key.ne("")].groupby("_conn_key", sort=False).groups
    ids = reference.groupby("kegg_id", sort=False).groups
    preferred = {str(kid).strip().upper() for kid in (preferred_kegg_ids or set()) if re.fullmatch(r"C\d{5}", str(kid).strip())}
    audits, outcomes = [], []
    unknown = {"", "unknown", "unknown metabolite", "unidentified", "null", "n/a"}
    empty = reference.iloc[:0]
    for index, row in result.iterrows():
        if row.mapping_status in {"approved", "rejected", "excluded"} or any(
                row[c].strip() for c in ("kegg_id", "reviewer", "reviewed_at")):
            outcomes.append("preserved")
            audits.append([row.candidate_id, row.kegg_id, "", "", "existing_mapping", "preserved",
                           "preserved", False, "not_rechecked", "existing_mapping"])
            continue
        cleaned_name, query_key, was_cleaned = parse_msdial_candidate(row.candidate_name, row.structure_id)
        query_name = name_key(cleaned_name)
        full_key = INCHIKEY.fullmatch(query_key) is not None
        direct = re.fullmatch(r"(?:(?:kegg|cpd):)?(C\d{5})", cleaned_name.strip(), flags=re.I)
        if direct:
            name_hits = reference.loc[ids.get(direct[1].upper(), [])].copy()
            name_method = "verified_kegg_id"
        elif query_name in unknown:
            name_hits = empty.copy()
            name_method = "exact_name"
        else:
            name_hits = reference.loc[names.get(query_name, [])].copy()
            name_method = "exact_cleaned_name" if was_cleaned else "exact_name"
            if name_hits.empty and query_name.endswith("ic acid"):
                conjugate_key = query_name[:-7] + "ate"
                if conjugate_key in names:
                    name_hits = reference.loc[names.get(conjugate_key, [])].copy()
                    name_method = "exact_conjugate_name"
            if name_hits.empty:
                desalted = name_key(strip_salt_or_adduct(cleaned_name))
                if desalted and desalted != query_name and desalted in names:
                    name_hits = reference.loc[names.get(desalted, [])].copy()
                    name_method = "exact_desalted_name"
            # When an unprefixed MS-DIAL amino acid/metabolite hits either nothing
            # in the target organism library or multiple stereoisomers (e.g. generic
            # C16436 Valine vs pathway L-Valine C00183), test exact L-<name> only
            # when preferred organism pathway IDs disambiguate it cleanly.
            if preferred and not STEREO_PREFIX_RE.match(query_name):
                cur_ids = set(name_hits.kegg_id)
                l_key = f"l-{query_name}"
                l_hits = reference.loc[names.get(l_key, [])].copy()
                l_pref = l_hits[l_hits.kegg_id.isin(preferred)] if not l_hits.empty else empty.copy()
                pref_direct = name_hits[name_hits.kegg_id.isin(preferred)] if not name_hits.empty else empty.copy()
                if pref_direct.kegg_id.nunique() == 1 and name_hits.kegg_id.nunique() > 1:
                    name_hits = pref_direct.copy()
                    name_method = f"{name_method}_organism_preferred"
                elif (not cur_ids.intersection(preferred)) and l_pref.kegg_id.nunique() == 1:
                    name_hits = pd.concat([name_hits, l_pref], ignore_index=True) if not name_hits.empty else l_pref.copy()
                    name_method = "exact_l_isomer_preferred"
        key_hits = reference.loc[keys.get(query_key, [])].copy() if full_key else empty.copy()
        conn_hits = empty.copy()
        used_connectivity_fallback = False
        if key_hits.empty and name_hits.empty and full_key:
            q_conn = query_key[:14]
            if q_conn in conn_keys:
                conn_hits = reference.loc[conn_keys.get(q_conn, [])].copy()
                if preferred and conn_hits.kegg_id.nunique() > 1:
                    c_pref = conn_hits[conn_hits.kegg_id.isin(preferred)]
                    if c_pref.kegg_id.nunique() == 1:
                        conn_hits = c_pref.copy()
                used_connectivity_fallback = not conn_hits.empty
        name_ids = set(name_hits.kegg_id)
        if preferred and len(name_ids) > 1:
            pref_ids = name_ids.intersection(preferred)
            if len(pref_ids) == 1:
                name_ids = pref_ids
        key_ids = set(key_hits.kegg_id)
        conn_ids = set(conn_hits.kegg_id)
        conflict = bool(key_ids and name_ids and not key_ids.intersection(name_ids))
        # A supplied full key must not be silently replaced by a conflicting name.
        conflict |= bool(full_key and not key_ids and not used_connectivity_fallback and name_hits.inchikey.ne("").any())
        chosen = key_ids or name_ids or conn_ids
        method = (
            "exact_inchikey" if key_ids
            else name_method if name_ids
            else "inchikey_connectivity_block" if conn_ids
            else "none"
        )
        structure = (
            "exact_full_inchikey" if key_ids
            else "connectivity_block_only_stereo_review_required" if conn_ids
            else "not_verified" if query_key
            else "not_supplied"
        )
        if conflict:
            chosen, method, structure = key_ids | name_ids, "identity_conflict", "conflict"
        status = "conflict" if conflict else "ambiguous" if len(chosen) > 1 else "matched" if chosen else "unmatched"
        outcomes.append(status)
        result.at[index, "mapping_status"] = "ambiguous" if status in {"conflict", "ambiguous"} else "pending" if chosen else "unmatched"
        result.at[index, "kegg_id"] = next(iter(chosen)) if status == "matched" else ""
        candidate_list = "|".join(sorted(set(name_hits.kegg_id) | set(conn_hits.kegg_id) | chosen))
        for column, value in zip(MATCH_COLUMNS, [method, status, candidate_list, structure, source]):
            result.at[index, column] = value
        note = (f"Automatic candidate lookup: {method}; {status}; IDs={','.join(sorted(chosen)) or 'none'}; "
                f"structure_check={structure}; {source}. Human review required.")
        result.at[index, "evidence"] = "; ".join(filter(None, [row.evidence.strip(), note]))
        hits = pd.concat([
            name_hits.assign(hit_basis=name_method),
            key_hits.assign(hit_basis="exact_inchikey"),
            conn_hits.assign(hit_basis="inchikey_connectivity_block"),
        ])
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
