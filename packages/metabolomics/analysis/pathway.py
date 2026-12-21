"""通路输入校验与审计，由 MetaboAnalystR 执行富集。

All joins and tables use pandas. SciPy/statsmodels independently verify backend
counts, P values and the BH family, rather than providing a silent fallback.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any
import re

import numpy as np
import pandas as pd
from scipy.stats import hypergeom
from statsmodels.stats.multitest import multipletests


MAPPING_COLUMNS = ["candidate_id", "kegg_id", "mapping_status", "compound_representative",
                   "reviewer", "reviewed_at", "evidence", "candidate_name", "structure_id"]
RESULT_COLUMNS = ["comparison", "organism", "pathway_id", "pathway_name", "background_size",
                  "query_size", "pathway_size", "hits", "expected_hits", "p_value",
                  "pathway_fdr_bh", "impact", "significant", "backend_reported"]
SUPPORTED_ANNOTATIONS = {"library_msms_supported", "standard_support_reported_by_reviewer"}
TENTATIVE_ANNOTATIONS = {"named_without_msms_support", "non_msms_candidate", "manual_candidate_reviewed"}


@dataclass(frozen=True)
class PathwayConfig:
    library_version: str = "current"
    pathway_fdr: float = 0.05
    require_qc_enabled: bool = True
    timeout_seconds: float = 600.0
    expected_r_package_version: str | None = None
    backend: str = "local"
    allow_tentative_annotations: bool = False

    def __post_init__(self) -> None:
        if self.backend not in {"api", "local", "python_ora"}:
            raise ValueError("backend must be api, local, or python_ora.")
        if self.library_version not in {"current", "v2018"}:
            raise ValueError("library_version must be current or v2018.")
        if self.backend in {"local", "python_ora"} and self.library_version != "current":
            raise ValueError("Local/python_ora snapshots currently support library_version=current only.")
        for name in ("pathway_fdr", "timeout_seconds"):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not np.isfinite(value):
                raise ValueError(f"{name} must be finite numeric.")
        if not 0 < self.pathway_fdr <= 1 or self.timeout_seconds <= 0:
            raise ValueError("Invalid FDR threshold or timeout.")
        if not isinstance(self.require_qc_enabled, bool):
            raise ValueError("require_qc_enabled must be boolean.")
        if not isinstance(self.allow_tentative_annotations, bool):
            raise ValueError("allow_tentative_annotations must be boolean.")
        if self.expected_r_package_version is not None and not re.fullmatch(r"\d+(?:\.\d+)+", self.expected_r_package_version):
            raise ValueError("expected_r_package_version must be an R package version.")


def require_columns(table: pd.DataFrame, columns: list[str], label: str) -> None:
    missing = set(columns) - set(table.columns)
    if missing:
        raise ValueError(f"{label}: missing columns {sorted(missing)}")


def boolean_column(series: pd.Series, label: str) -> pd.Series:
    text = series.astype("string").str.strip().str.lower()
    if not text.isin(["true", "false", "1", "0"]).all():
        raise ValueError(f"{label}: invalid or missing boolean.")
    return text.map({"true": True, "false": False, "1": True, "0": False}).astype(bool)


def _key(table: pd.DataFrame, column: str, label: str) -> None:
    values = table[column].astype("string")
    if values.isna().any() or values.str.strip().eq("").any() or values.duplicated().any():
        raise ValueError(f"{label}: {column} must be nonempty and unique.")
    if not values.eq(values.str.strip()).all():
        raise ValueError(f"{label}: whitespace in {column}.")


def validate_summary(tables: dict[str, pd.DataFrame], report: dict[str, Any]) -> None:
    """Reject significant-only tables and mixed evidence/representative exports."""
    if report.get("success") is not True or report.get("pipeline") != "metabolite_evidence_summary" or report.get("schema_version") != 1:
        raise ValueError("A successful schema_version=1 metabolite summary is required.")
    evidence, mapping, changes = (tables[n] for n in ("feature_evidence", "metabolite_feature_map", "metabolite_changes"))
    shared = ["feature_key", "candidate_id", "candidate_name", "structure_id", "is_representative", "excluded_by_review"]
    require_columns(evidence, shared + ["annotation_basis", "quantification_status", "qc_filter_status"], "feature_evidence")
    require_columns(mapping, shared, "metabolite_feature_map")
    require_columns(changes, shared + ["comparison", "p_value", "fdr_bh", "significant", "log2fc", "test_status",
                    "source_fdr_threshold", "source_absolute_log2fc_threshold", "statistical_unit", "fdr_scope",
                    "analysis_design", "member_direction_conflict"], "metabolite_changes")
    for label, table in (("evidence", evidence), ("mapping", mapping)):
        _key(table, "feature_key", label)
        for col in ("is_representative", "excluded_by_review"):
            table[col] = boolean_column(table[col], col)
    if set(evidence.feature_key) != set(mapping.feature_key):
        raise ValueError("Evidence and feature map contain different features.")
    left, right = evidence.set_index("feature_key"), mapping.set_index("feature_key").loc[evidence.feature_key]
    for col in shared[1:]:
        if not left[col].fillna("").astype(str).equals(right[col].fillna("").astype(str)):
            raise ValueError(f"Evidence/map mismatch: {col}")
    if report.get("summary", {}).get("input_features") != len(evidence):
        raise ValueError("Summary feature count mismatch.")
    reps = evidence[evidence.is_representative & ~evidence.excluded_by_review]
    if reps.candidate_id.duplicated().any():
        raise ValueError("A candidate has multiple representatives.")
    active_ids = set(evidence.loc[~evidence.excluded_by_review, "candidate_id"])
    if set(reps.candidate_id) != active_ids:
        raise ValueError("An active candidate lacks a representative.")
    if changes.duplicated(["comparison", "candidate_id"]).any():
        raise ValueError("Duplicate candidate/comparison rows.")
    if changes.empty or changes.comparison.fillna("").eq("").any():
        raise ValueError("No complete comparison table available.")
    for comparison, group in changes.groupby("comparison", sort=False):
        if set(group.feature_key) != set(reps.feature_key) or len(group) != len(reps):
            raise ValueError(f"{comparison}: full representative table required, not significant-only input.")
    for col in ("is_representative", "excluded_by_review", "significant", "member_direction_conflict"):
        changes[col] = boolean_column(changes[col], col)
    for col in shared[1:] + ["annotation_basis", "quantification_status", "qc_filter_status"]:
        require_columns(changes, [col], "metabolite_changes")
        expected = changes.feature_key.map(left[col]).fillna("").astype(str)
        if not changes[col].fillna("").astype(str).eq(expected).all():
            raise ValueError(f"Changes/evidence mismatch: {col}")
    if not changes.statistical_unit.eq("feature").all():
        raise ValueError("Source statistics must retain the feature statistical unit.")
    for col in ("p_value", "fdr_bh", "log2fc", "source_fdr_threshold", "source_absolute_log2fc_threshold"):
        original = changes[col].replace("", np.nan)
        values = pd.to_numeric(original, errors="coerce")
        if (original.notna() & values.isna()).any() or np.isinf(values.to_numpy(float)).any():
            raise ValueError(f"Invalid numeric column: {col}")
        changes[col] = values
    for col in ("p_value", "fdr_bh"):
        if not changes[col].dropna().between(0, 1).all():
            raise ValueError(f"Invalid probability: {col}")
    if not changes.source_fdr_threshold.between(0, 1, inclusive="right").all():
        raise ValueError("Invalid source FDR threshold.")
    overall = changes.analysis_design.eq("repeated_measures")
    if not changes.analysis_design.isin(["paired", "independent", "repeated_measures"]).all():
        raise ValueError("Unsupported source statistical design.")
    if not changes.loc[~overall, "source_absolute_log2fc_threshold"].ge(0).all():
        raise ValueError("Missing source effect threshold.")
    expected_sig = changes.fdr_bh.le(changes.source_fdr_threshold) & changes.p_value.notna()
    expected_sig &= overall | changes.log2fc.abs().ge(changes.source_absolute_log2fc_threshold)
    if not changes.significant.eq(expected_sig).all():
        raise ValueError("Source significant flags disagree with M06 thresholds.")
    if changes.loc[overall, "log2fc"].notna().any():
        raise ValueError("Overall time tests must not have a signed log2FC.")


def mapping_template(evidence: pd.DataFrame) -> pd.DataFrame:
    result = evidence[["candidate_id", "candidate_name", "structure_id"]].drop_duplicates("candidate_id").copy()
    for col in MAPPING_COLUMNS[1:]:
        if col not in result:
            result[col] = ""
    result["mapping_status"] = "pending"
    result["compound_representative"] = False
    return result


def prepare_compounds(changes: pd.DataFrame, mapping: pd.DataFrame, comparison: str,
                      config: PathwayConfig) -> tuple[pd.DataFrame, pd.DataFrame]:
    """One KEGG ID per counted compound; never choose the minimum source P."""
    if comparison not in set(changes.comparison):
        available = sorted(changes.comparison.dropna().astype(str).unique())
        message = f"Unknown comparison {comparison!r}. Available comparisons: {', '.join(available)}."
        if available == ["overall"]:
            message += (" This summary contains only the overall time test; pairwise comparisons "
                        "require separate source statistical analyses and an updated summary.")
        raise ValueError(message)
    require_columns(mapping, MAPPING_COLUMNS, "compound_mapping")
    mapping = mapping[MAPPING_COLUMNS].copy().fillna("")
    _key(mapping, "candidate_id", "compound_mapping")
    if not set(mapping.candidate_id).issubset(set(changes.candidate_id)):
        raise ValueError("Mapping contains candidate IDs absent from the summary.")
    if not mapping.mapping_status.isin(["approved", "pending", "unmatched", "ambiguous", "rejected", "excluded"]).all():
        raise ValueError("Unknown mapping_status.")
    mapping["compound_representative"] = boolean_column(mapping.compound_representative, "compound_representative")
    approved = mapping.mapping_status.eq("approved")
    identities = changes.drop_duplicates("candidate_id").set_index("candidate_id")
    for col in ("candidate_name", "structure_id"):
        expected = mapping.candidate_id.map(identities[col]).fillna("").astype(str)
        if not mapping.loc[approved, col].astype(str).eq(expected.loc[approved]).all():
            raise ValueError(f"Approved mapping identity mismatch: {col}; regenerate the template for this summary.")
    if not mapping.loc[approved, "kegg_id"].str.fullmatch(r"C\d{5}").all():
        raise ValueError("Approved mappings require exactly one KEGG Compound ID (Cxxxxx).")
    for col in ("reviewer", "reviewed_at", "evidence"):
        if mapping.loc[approved, col].astype(str).str.strip().eq("").any():
            raise ValueError(f"Approved mapping requires {col}.")
    if pd.to_datetime(mapping.loc[approved, "reviewed_at"], errors="coerce", utc=True).isna().any():
        raise ValueError("Invalid mapping review date.")
    mapping = mapping.rename(columns={"reviewer": "mapping_reviewer", "reviewed_at": "mapping_reviewed_at", "evidence": "mapping_evidence",
                                      "candidate_name": "mapping_candidate_name", "structure_id": "mapping_structure_id"})
    audit = changes.loc[changes.comparison.eq(comparison)].merge(mapping, on="candidate_id", how="left", validate="one_to_one")
    audit["selection_reason"] = ""

    def exclude(mask: pd.Series, reason: str) -> None:
        audit.loc[mask, "selection_reason"] += reason + ";"

    exclude(~audit.mapping_status.eq("approved"), "mapping_not_approved")
    accepted_annotations = SUPPORTED_ANNOTATIONS
    if config.allow_tentative_annotations:
        accepted_annotations = accepted_annotations | TENTATIVE_ANNOTATIONS
    audit["tentative_annotation_included"] = (
        config.allow_tentative_annotations & audit.mapping_status.eq("approved")
        & audit.annotation_basis.isin(TENTATIVE_ANNOTATIONS)
    )
    exclude(~audit.annotation_basis.isin(accepted_annotations), "annotation_requires_review")
    exclude(~audit.quantification_status.eq("eligible_continuous"), "quantification_requires_review")
    exclude(audit.excluded_by_review, "excluded_by_reviewer")
    exclude(audit.member_direction_conflict, "member_direction_conflict")
    exclude(~audit.test_status.isin(["ok", "constant_equal"]) | audit.p_value.isna() | audit.fdr_bh.isna(), "invalid_source_test")
    if config.require_qc_enabled:
        exclude(~audit.qc_filter_status.eq("enabled"), "qc_not_fully_enabled")
    # Resolve duplicated identities before eligibility filtering so an ineligible
    # chosen representative is never replaced by a more significant candidate.
    for _, group in audit[audit.mapping_status.eq("approved")].groupby("kegg_id", sort=True):
        if len(group) == 1:
            continue
        structures = set(group.structure_id.fillna("").astype(str)) - {""}
        if len(structures) > 1:
            exclude(audit.index.isin(group.index), "conflicting_structures_for_kegg")
            continue
        selected = group.index[group.compound_representative.eq(True)]
        if len(selected) != 1:
            exclude(audit.index.isin(group.index), "duplicate_kegg_needs_one_reviewed_representative")
        else:
            exclude(audit.index.isin(group.index.difference(selected)), "supporting_candidate_not_counted")
    audit["selection_reason"] = audit.selection_reason.str.rstrip(";")
    audit["eligible"] = audit.selection_reason.eq("")
    compounds = audit[audit.eligible].copy().sort_values("kegg_id").reset_index(drop=True)
    if compounds.kegg_id.duplicated().any():
        raise ValueError("Internal error: nonunique compound input.")
    return compounds, audit


def audit_backend(compounds: pd.DataFrame, membership: pd.DataFrame, raw: pd.DataFrame,
                  comparison: str, organism: str, config: PathwayConfig,
                  library: pd.DataFrame | None = None
                  ) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Check a complete filtered pathway family, including zero-hit pathways.

    MetaboAnalystR rounds results to five significant digits and omits zero-hit
    rows after BH adjustment. Their known P=1 rows are restored and labelled.
    """
    require_columns(membership, ["pathway_id", "pathway_name", "kegg_id"], "backend membership")
    require_columns(raw, ["pathway_id", "pathway_size", "hits", "expected_hits", "p_value", "pathway_fdr_bh", "impact"], "backend results")
    membership = membership.copy()
    if membership.empty or membership[["pathway_id", "kegg_id"]].isna().any().any():
        raise ValueError("Backend did not provide the full filtered pathway membership.")
    if membership.duplicated(["pathway_id", "kegg_id"]).any() or not membership.kegg_id.str.fullmatch(r"C\d{5}").all():
        raise ValueError("Invalid or duplicate backend membership.")
    if membership.pathway_id.eq("").any() or not membership.groupby("pathway_id").pathway_name.nunique(dropna=False).eq(1).all():
        raise ValueError("Inconsistent backend pathway names.")
    expected_impact = None
    if library is not None:
        require_columns(library, ["pathway_id", "pathway_name", "kegg_id", "node_importance"], "library snapshot")
        if library.duplicated(["pathway_id", "kegg_id"]).any():
            raise ValueError("Duplicate library membership.")
        filtered = library[library.kegg_id.isin(compounds.kegg_id)].copy()
        keys = ["pathway_id", "pathway_name", "kegg_id"]
        expected = filtered[keys].sort_values(keys).reset_index(drop=True)
        actual = membership[keys].sort_values(keys).reset_index(drop=True)
        if not actual.equals(expected):
            raise ValueError("Backend membership differs from the full library/background intersection.")
        weights = pd.to_numeric(library.node_importance, errors="coerce")
        if not np.isfinite(weights.to_numpy(float)).all() or not weights.between(0, 1).all():
            raise ValueError("Invalid library node importance.")
        library = library.assign(node_importance=weights)
        hits = library.kegg_id.isin(compounds.loc[compounds.significant, "kegg_id"])
        expected_impact = library.assign(hit_weight=library.node_importance.where(hits, 0)).groupby("pathway_id").hit_weight.sum()
    elif config.backend == "local":
        raise ValueError("Local backend must provide full library membership and topology.")
    universe = set(membership.kegg_id)
    if not universe.issubset(set(compounds.kegg_id)):
        raise ValueError("Backend ignored the experimental background filter.")
    background = compounds[compounds.kegg_id.isin(universe)].copy()
    query = set(background.loc[background.significant, "kegg_id"])
    if len(query) < 3 or membership.pathway_id.nunique() < 2:
        raise ValueError("Backend result has insufficient query compounds or pathways.")
    membership["query_hit"] = membership.kegg_id.isin(query)
    counts = membership.groupby("pathway_id", sort=True).agg(
        pathway_name=("pathway_name", "first"), pathway_size=("kegg_id", "size"), hits=("query_hit", "sum"))
    counts["expected_hits"] = counts.pathway_size * len(query) / len(universe)
    expected_p = hypergeom.sf(counts.hits.to_numpy() - 1, len(universe), counts.pathway_size.to_numpy(), len(query))
    expected_fdr = multipletests(expected_p, method="fdr_bh")[1]
    _key(raw, "pathway_id", "backend results")
    returned = set(raw.pathway_id)
    if not returned.issubset(set(counts.index)) or not set(counts.index[counts.hits.gt(0)]).issubset(returned):
        raise ValueError("Backend omitted hit pathways or returned unknown pathways.")
    values = raw.set_index("pathway_id").reindex(counts.index)
    for col in ("pathway_size", "hits", "expected_hits", "p_value", "pathway_fdr_bh", "impact"):
        source = values.loc[values.index.isin(returned), col]
        parsed = pd.to_numeric(source, errors="coerce")
        if not np.isfinite(parsed.to_numpy(float)).all():
            raise ValueError(f"Invalid backend numeric field: {col}")
        values[col] = pd.to_numeric(values[col], errors="coerce")
    present = counts.index.isin(returned)
    for col, expected in (("pathway_size", counts.pathway_size), ("hits", counts.hits),
                          ("expected_hits", counts.expected_hits), ("p_value", expected_p), ("pathway_fdr_bh", expected_fdr)):
        exact_count = col in {"pathway_size", "hits"}
        if not np.allclose(values.loc[present, col], np.asarray(expected)[present],
                           rtol=0 if exact_count else 6e-5, atol=0):
            raise ValueError(f"Backend {col} disagrees with the submitted sets/BH family.")
    for col in ("p_value", "pathway_fdr_bh", "impact"):
        if not values.loc[present, col].between(0, 1).all():
            raise ValueError(f"Backend {col} outside [0,1].")
    if expected_impact is not None and not np.allclose(
        values.loc[present, "impact"], expected_impact.reindex(counts.index)[present], rtol=6e-5, atol=0
    ):
        raise ValueError("Backend impact disagrees with the library topology/query.")
    counts["p_value"] = values.p_value.fillna(1.0)
    counts["pathway_fdr_bh"] = values.pathway_fdr_bh.fillna(1.0)
    counts["impact"] = values.impact.fillna(0.0)
    counts["comparison"], counts["organism"] = comparison, organism
    counts["background_size"], counts["query_size"] = len(universe), len(query)
    counts["backend_reported"] = present
    counts["significant"] = counts.pathway_fdr_bh.le(config.pathway_fdr)
    results = counts.reset_index()[RESULT_COLUMNS].sort_values(["pathway_fdr_bh", "p_value", "pathway_id"])
    members = membership.merge(background, on="kegg_id", validate="many_to_one")
    return results, members, background


def run_python_ora_enrichment(
    compounds: pd.DataFrame,
    library: pd.DataFrame,
    comparison: str,
    organism: str,
    config: PathwayConfig,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Pure-Python hypergeometric ORA without topology impact (exploratory_no_topology).

    Returns `(results, members, background, filtered_membership, ora_results)`.
    """
    require_columns(library, ["pathway_id", "pathway_name", "kegg_id"], "KEGG REST library snapshot")
    clean_lib = library[["pathway_id", "pathway_name", "kegg_id"]].copy().fillna("").astype(str)
    for col in ("pathway_id", "pathway_name", "kegg_id"):
        clean_lib[col] = clean_lib[col].str.strip()
    clean_lib = clean_lib[
        clean_lib["pathway_id"].ne("") & clean_lib["kegg_id"].str.fullmatch(r"C\d{5}")
    ].drop_duplicates(["pathway_id", "kegg_id"])
    if clean_lib.empty:
        raise ValueError("KEGG REST pathway snapshot contains no valid compound-pathway links.")
    filtered = clean_lib[clean_lib["kegg_id"].isin(compounds["kegg_id"])].copy().reset_index(drop=True)
    universe = set(filtered["kegg_id"])
    query = set(compounds.loc[compounds["significant"] & compounds["kegg_id"].isin(universe), "kegg_id"])
    if len(query) < 3 or filtered["pathway_id"].nunique() < 2:
        raise ValueError("Insufficient pathway/query coverage in KEGG REST snapshot (need >=3 query hits and >=2 pathways).")
    filtered_for_calc = filtered.assign(query_hit=filtered["kegg_id"].isin(query))
    counts = filtered_for_calc.groupby("pathway_id", sort=True).agg(
        pathway_name=("pathway_name", "first"),
        pathway_size=("kegg_id", "size"),
        hits=("query_hit", "sum"),
    )
    counts["expected_hits"] = counts["pathway_size"] * len(query) / len(universe)
    p_values = hypergeom.sf(counts["hits"].to_numpy() - 1, len(universe), counts["pathway_size"].to_numpy(), len(query))
    fdr_values = multipletests(p_values, method="fdr_bh")[1]
    ora_results = pd.DataFrame({
        "pathway_id": counts.index,
        "pathway_size": counts["pathway_size"].to_numpy(),
        "hits": counts["hits"].to_numpy(),
        "expected_hits": counts["expected_hits"].to_numpy(),
        "p_value": p_values,
        "pathway_fdr_bh": fdr_values,
        "impact": 0.0,
    })
    results, members, background = audit_backend(
        compounds[compounds["kegg_id"].isin(universe)],
        filtered[["pathway_id", "pathway_name", "kegg_id"]],
        ora_results,
        comparison,
        organism,
        config,
        library=None,
    )
    return results, members, background, filtered[["pathway_id", "pathway_name", "kegg_id"]], ora_results
