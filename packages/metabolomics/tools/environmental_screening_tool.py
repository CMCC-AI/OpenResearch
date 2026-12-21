"""根据 MS-DIAL 注释筛查环境污染物候选。

This module does not perform MS/MS spectral matching. It only combines
MS-DIAL exported annotation tables with local GNPS MSP metadata and applies
local screening rules to label environmental pollutant candidates.
"""

from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Sequence

import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from storage_paths import resolve_database_path, resolve_path


Polarity = str

DEFAULT_MSP_LIBRARIES: dict[str, Path] = {
    "pos": Path("database/msdial_lib/MSMS-Pos-GNPS.msp"),
    "neg": Path("database/msdial_lib/MSMS-Neg-GNPS.msp"),
}
DEFAULT_SUSPECT_CATALOG = Path("database/curated_exposome_suspects.csv")
SUSPECT_COLUMNS = [
    "compound_name",
    "inchikey_14",
    "formula",
    "exact_mass",
    "source_domain",
    "environmental_category",
    "cas_rn",
    "comptox_dtxsid",
    "norman_class",
]

LIBRARY_COLUMNS = [
    "library_name",
    "library_precursor_mz",
    "library_adduct",
    "library_formula",
    "library_ontology",
    "library_inchikey",
    "library_smiles",
    "library_ion_mode",
    "library_comment",
    "library_num_peaks",
    "library_source_file",
]

MSP_FIELD_TO_COLUMN = {
    "name": "library_name",
    "precursormz": "library_precursor_mz",
    "precursortype": "library_adduct",
    "formula": "library_formula",
    "ontology": "library_ontology",
    "inchikey": "library_inchikey",
    "smiles": "library_smiles",
    "ionmode": "library_ion_mode",
    "comment": "library_comment",
    "numpeaks": "library_num_peaks",
}

ENVIRONMENTAL_CATEGORY_KEYWORDS: dict[str, tuple[str, ...]] = {
    "pesticide": (
        "pesticide",
        "herbicide",
        "fungicide",
        "insecticide",
        "acaricide",
        "nematicide",
        "rodenticide",
        "triazine",
        "triazines",
        "pyrethroid",
        "neonicotinoid",
        "carbamate pesticide",
        "carbamate insecticide",
        "organophosphate pesticide",
        "atrazine",
        "simazine",
        "terbuthylazine",
        "chlorpyrifos",
        "diazinon",
        "malathion",
        "glyphosate",
        "imidacloprid",
    ),
    "pfas_or_fluorinated_pollutant": (
        "pfas",
        "perfluoro",
        "polyfluoro",
        "fluorotelomer",
        "pfoa",
        "pfos",
        "pfhxs",
        "perfluorooct",
        "perfluorohex",
        "perfluorobutane",
    ),
    "plasticizer_or_plastic_additive": (
        "phthalate",
        "terephthalate",
        "adipate",
        "sebacate",
        "plasticizer",
        "bisphenol",
        "bpa",
        "benzophenone",
        "uv stabilizer",
        "uv absorber",
    ),
    "pah_or_combustion_product": (
        "polycyclic aromatic hydrocarbon",
        "pah",
        "anthracene",
        "phenanthrene",
        "pyrene",
        "fluoranthene",
        "chrysene",
        "benzo[a]pyrene",
    ),
    "paraben_or_preservative": (
        "paraben",
        "methylparaben",
        "ethylparaben",
        "propylparaben",
        "butylparaben",
        "preservative",
    ),
    "flame_retardant": (
        "flame retardant",
        "organophosphate ester",
        "phosphate ester",
        "pbde",
        "tcep",
        "tcpp",
        "tdcpp",
        "triphenyl phosphate",
        "tris phosphate",
    ),
    "surfactant": (
        "surfactant",
        "alkylbenzene sulfonate",
        "linear alkylbenzene",
        "benzalkonium",
        "quaternary ammonium",
        "perfluoroalkyl sulfonate",
    ),
    "pharmaceutical_or_personal_care_product": (
        "antibiotic",
        "pharmaceutical",
        "personal care product",
        "ppcp",
        "antidepressant",
        "beta blocker",
        "analgesic",
        "sulfonamide",
        "tetracycline",
        "fluoroquinolone",
        "triclosan",
    ),
    "industrial_chemical": (
        "industrial chemical",
        "solvent",
        "dye",
        "antioxidant",
        "corrosion inhibitor",
        "benzotriazole",
        "benzothiazole",
    ),
}

TEXT_NA_VALUES = {"", "nan", "none", "null", "<na>", "unknown", "n/a", "na"}
TRUE_VALUES = {"true", "t", "yes", "y", "1"}
FALSE_VALUES = {"false", "f", "no", "n", "0"}
MSDIAL_NAME_PREFIX_RE = re.compile(
    r"^(?:low\s*score|no\s*ms2|no\s*ms/ms|without\s*ms2|w/o\s*ms2|ms1\s*match|likely|putative)\s*:\s*",
    flags=re.IGNORECASE,
)


@dataclass
class EnvironmentalScreeningResult:
    """Summary of one environmental screening run."""

    total_features: int
    candidate_count: int
    library_count: int
    output_dir: str
    screened_table: str
    candidate_table: str
    source_summary_table: str | None = None
    trajectory_table: str | None = None


def _is_missing_text(value: object) -> bool:
    try:
        if pd.isna(value):
            return True
    except (TypeError, ValueError):
        pass
    text = str(value).strip()
    return text.lower() in TEXT_NA_VALUES


def _clean_text(value: object) -> str:
    if _is_missing_text(value):
        return ""
    return str(value).strip()


def _normalize_msp_key(key: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", key.lower())


def clean_msdial_metabolite_name(value: object) -> str:
    """Remove MS-DIAL annotation prefixes while keeping the reported name."""
    text = _clean_text(value)
    if not text:
        return ""
    while True:
        updated = MSDIAL_NAME_PREFIX_RE.sub("", text).strip()
        if updated == text:
            break
        text = updated
    return "" if text.lower() in TEXT_NA_VALUES else text


def normalize_compound_name(value: object) -> str:
    """Build a compact compound-name key for local metadata matching."""
    text = clean_msdial_metabolite_name(value).lower()
    if not text:
        return ""
    return re.sub(r"[^a-z0-9]+", "", text)


def normalize_inchikey(value: object) -> str:
    text = _clean_text(value).upper()
    return "" if not text or text.lower() in TEXT_NA_VALUES else text


def normalize_smiles(value: object) -> str:
    text = _clean_text(value)
    return "" if not text else text


def combine_unique_values(values: Iterable[object], separator: str = "; ") -> str:
    unique_values: list[str] = []
    seen: set[str] = set()
    for value in values:
        if _is_missing_text(value):
            continue
        text = str(value).strip()
        if text not in seen:
            seen.add(text)
            unique_values.append(text)
    return separator.join(unique_values)


def read_msp_library(path: str | Path) -> pd.DataFrame:
    """Parse metadata fields from an MSP library file."""
    library_path = resolve_database_path(path)
    if not library_path.is_file() or library_path.stat().st_size == 0:
        raise FileNotFoundError(f"MSP library is missing or empty: {library_path}")

    records: list[dict[str, object]] = []
    current: dict[str, str] = {}

    def flush_current() -> None:
        if not current:
            return
        record = {column: "" for column in LIBRARY_COLUMNS}
        for raw_key, value in current.items():
            column = MSP_FIELD_TO_COLUMN.get(raw_key)
            if column:
                record[column] = value
        record["library_source_file"] = library_path.name
        records.append(record)
        current.clear()

    with library_path.open("r", encoding="utf-8-sig", errors="replace") as stream:
        for raw_line in stream:
            line = raw_line.strip()
            if not line:
                flush_current()
                continue
            if ":" not in line:
                continue
            raw_key, value = line.split(":", 1)
            key = _normalize_msp_key(raw_key)
            value = value.strip()
            if key in current and current[key]:
                current[key] = f"{current[key]}; {value}"
            else:
                current[key] = value
    flush_current()

    library = pd.DataFrame(records, columns=LIBRARY_COLUMNS)
    library["library_precursor_mz"] = pd.to_numeric(
        library["library_precursor_mz"], errors="coerce"
    )
    library["library_num_peaks"] = pd.to_numeric(
        library["library_num_peaks"], errors="coerce"
    ).astype("Int64")
    library["library_inchikey_normalized"] = library["library_inchikey"].map(normalize_inchikey)
    library["library_smiles_normalized"] = library["library_smiles"].map(normalize_smiles)
    library["library_name_normalized"] = library["library_name"].map(normalize_compound_name)
    return library


def read_annotation_table(path: str | Path) -> pd.DataFrame:
    """Read an MS-DIAL exported annotation CSV file."""
    annotation_path = resolve_path(path)
    if not annotation_path.is_file() or annotation_path.stat().st_size == 0:
        raise FileNotFoundError(f"Annotation table is missing or empty: {annotation_path}")
    table = pd.read_csv(annotation_path, encoding="utf-8-sig", low_memory=False)
    table.columns = [str(column).strip() for column in table.columns]
    return table


def _find_column(table: pd.DataFrame, candidates: Sequence[str]) -> str | None:
    lookup = {str(column).strip().lower(): str(column) for column in table.columns}
    for candidate in candidates:
        column = lookup.get(candidate.lower())
        if column is not None:
            return column
    return None


def _series_or_empty(table: pd.DataFrame, candidates: Sequence[str]) -> pd.Series:
    column = _find_column(table, candidates)
    if column is None:
        return pd.Series([""] * len(table), index=table.index, dtype="string")
    return table[column]


def _parse_bool(value: object) -> bool:
    if isinstance(value, bool):
        return value
    if _is_missing_text(value):
        return False
    text = str(value).strip().lower()
    if text in TRUE_VALUES:
        return True
    if text in FALSE_VALUES:
        return False
    return False


def _has_msms_evidence(row: dict[str, object]) -> bool:
    for column in ("MS/MS matched", "MS/MS assigned"):
        if column in row and _parse_bool(row[column]):
            return True
    return False


def _normalize_ion_mode(value: object) -> str | None:
    if _is_missing_text(value):
        return None
    text = str(value).strip().lower()
    if text in {"pos", "positive", "+", "p"}:
        return "pos"
    if text in {"neg", "negative", "-", "n"}:
        return "neg"
    return None


def _infer_ion_mode_from_adduct(value: object) -> str | None:
    text = _clean_text(value)
    if not text:
        return None
    if "+" in text and "-" not in text:
        return "pos"
    if "-" in text and "+" not in text:
        return "neg"
    return None


def infer_ion_mode(table: pd.DataFrame) -> str | None:
    """Infer ion mode when one clear polarity is present in the annotation table."""
    adduct_column = _find_column(table, ["Adduct type", "Adduct", "Precursor type"])
    if adduct_column is None:
        return None
    modes = {
        mode
        for mode in table[adduct_column].map(_infer_ion_mode_from_adduct)
        if mode is not None
    }
    return next(iter(modes)) if len(modes) == 1 else None


def _element_count(formula: object, element: str) -> int:
    text = _clean_text(formula)
    if not text:
        return 0
    matches = re.finditer(rf"{re.escape(element)}(\d*)", text)
    total = 0
    for match in matches:
        number = match.group(1)
        total += int(number) if number else 1
    return total


def _detect_structural_alerts(
    formulas: Iterable[object], smiles_values: Iterable[object]
) -> list[str]:
    alerts: list[str] = []
    for formula in formulas:
        fluorine_count = _element_count(formula, "F")
        chlorine_count = _element_count(formula, "Cl")
        bromine_count = _element_count(formula, "Br")
        if fluorine_count >= 4:
            alerts.append("formula contains at least four fluorine atoms")
        if chlorine_count + bromine_count >= 2:
            alerts.append("formula contains multiple chlorine/bromine atoms")

    for smiles in smiles_values:
        text = _clean_text(smiles)
        if not text:
            continue
        if "P(=O)" in text or "OP(=O)" in text:
            alerts.append("SMILES contains an organophosphate-like pattern")
        if "C(F)(F)" in text or "C(F)(F)F" in text:
            alerts.append("SMILES contains a fluorinated carbon pattern")

    return sorted(set(alerts))


def _term_found(text: str, term: str) -> bool:
    if len(term) <= 3 and term.isalpha():
        return re.search(rf"\b{re.escape(term)}s?\b", text) is not None
    return term in text


def _classify_environmental_candidate(
    row: dict[str, object],
    library_summary: dict[str, object],
    include_structural_alerts: bool,
) -> tuple[list[str], list[str], bool, list[str]]:
    text_values = [
        row.get("Metabolite name", ""),
        row.get("clean_metabolite_name", ""),
        row.get("Ontology", ""),
        row.get("Formula", ""),
        row.get("Comment", ""),
        library_summary.get("library_names", ""),
        library_summary.get("library_ontologies", ""),
        library_summary.get("library_formulas", ""),
        library_summary.get("library_comments", ""),
    ]
    combined_text = " ".join(_clean_text(value).lower() for value in text_values if not _is_missing_text(value))

    categories: list[str] = []
    evidence: list[str] = []
    has_keyword_evidence = False
    for category, terms in ENVIRONMENTAL_CATEGORY_KEYWORDS.items():
        matched_terms = sorted({term for term in terms if _term_found(combined_text, term.lower())})
        if not matched_terms:
            continue
        categories.append(category)
        evidence.append(f"{category} keyword(s): {', '.join(matched_terms[:6])}")
        has_keyword_evidence = True

    if include_structural_alerts:
        structural_alerts = _detect_structural_alerts(
            [row.get("Formula", ""), library_summary.get("library_formulas", "")],
            [row.get("SMILES", ""), library_summary.get("library_smiles", "")],
        )
    else:
        structural_alerts = []

    return categories, evidence, has_keyword_evidence, structural_alerts


def _ensure_library_normalized_columns(library: pd.DataFrame) -> pd.DataFrame:
    table = library.copy()
    for column in LIBRARY_COLUMNS:
        if column not in table.columns:
            table[column] = ""
    if "library_inchikey_normalized" not in table.columns:
        table["library_inchikey_normalized"] = table["library_inchikey"].map(normalize_inchikey)
    if "library_smiles_normalized" not in table.columns:
        table["library_smiles_normalized"] = table["library_smiles"].map(normalize_smiles)
    if "library_name_normalized" not in table.columns:
        table["library_name_normalized"] = table["library_name"].map(normalize_compound_name)
    return table


def _build_library_index(library: pd.DataFrame, key_column: str) -> dict[str, list[dict[str, object]]]:
    index: dict[str, list[dict[str, object]]] = {}
    for record in library.to_dict("records"):
        key = record.get(key_column, "")
        if _is_missing_text(key):
            continue
        index.setdefault(str(key), []).append(record)
    return index


def _summarize_library_records(records: list[dict[str, object]]) -> dict[str, object]:
    if not records:
        return {
            "library_match_count": 0,
            "library_names": "",
            "library_precursor_mz": "",
            "library_adducts": "",
            "library_formulas": "",
            "library_ontologies": "",
            "library_inchikeys": "",
            "library_smiles": "",
            "library_ion_modes": "",
            "library_comments": "",
            "library_source_files": "",
        }
    return {
        "library_match_count": len(records),
        "library_names": combine_unique_values(record.get("library_name", "") for record in records),
        "library_precursor_mz": combine_unique_values(record.get("library_precursor_mz", "") for record in records),
        "library_adducts": combine_unique_values(record.get("library_adduct", "") for record in records),
        "library_formulas": combine_unique_values(record.get("library_formula", "") for record in records),
        "library_ontologies": combine_unique_values(record.get("library_ontology", "") for record in records),
        "library_inchikeys": combine_unique_values(record.get("library_inchikey", "") for record in records),
        "library_smiles": combine_unique_values(record.get("library_smiles", "") for record in records),
        "library_ion_modes": combine_unique_values(record.get("library_ion_mode", "") for record in records),
        "library_comments": combine_unique_values(record.get("library_comment", "") for record in records),
        "library_source_files": combine_unique_values(record.get("library_source_file", "") for record in records),
    }


def load_suspect_catalog(path: str | Path | None = None) -> pd.DataFrame:
    """Load the curated exposome suspect reference table (InChIKey-14 + name + exact mass/formula)."""
    if path is not None:
        target = resolve_path(path)
    else:
        target = resolve_database_path(DEFAULT_SUSPECT_CATALOG.relative_to("database"))
    if not target.is_file():
        return pd.DataFrame(columns=SUSPECT_COLUMNS)
    df = pd.read_csv(target, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    for col in SUSPECT_COLUMNS:
        if col not in df.columns:
            df[col] = ""
    df["__name_norm"] = df["compound_name"].map(normalize_compound_name)
    df["__ik14"] = df["inchikey_14"].astype(str).str.strip().str.upper().str[:14]
    df["__formula"] = df["formula"].astype(str).str.strip()
    df["__exact_mass"] = pd.to_numeric(df["exact_mass"], errors="coerce")
    return df


def _match_suspect_row(
    row: dict[str, object],
    suspect_by_ik14: dict[str, dict[str, object]],
    suspect_by_name: dict[str, dict[str, object]],
    suspect_by_formula: dict[str, list[dict[str, object]]],
    mass_tolerance_ppm: float = 10.0,
) -> tuple[dict[str, object] | None, str]:
    ik = str(row.get("__normalized_inchikey", "") or "")
    ik14 = ik[:14] if len(ik) >= 14 else ""
    if ik14 and ik14 in suspect_by_ik14:
        return suspect_by_ik14[ik14], "inchikey_14"
    name_norm = str(row.get("__normalized_name", "") or "")
    if name_norm and name_norm in suspect_by_name:
        return suspect_by_name[name_norm], "normalized_name"
    formula = _clean_text(row.get("Formula", ""))
    if formula and formula in suspect_by_formula:
        mz_raw = row.get("Average Mz") or row.get("Precursor m/z") or row.get("m/z")
        mz = pd.to_numeric(mz_raw, errors="coerce")
        if pd.notna(mz) and mz > 0:
            for cand in suspect_by_formula[formula]:
                em = cand.get("__exact_mass")
                if pd.notna(em) and em > 0:
                    ppm = abs(float(mz) - float(em)) / float(em) * 1e6
                    if ppm <= mass_tolerance_ppm:
                        return cand, "formula_exact_mass"
    return None, ""


def _assign_schymanski_level(
    *,
    has_name: bool,
    has_formula: bool,
    has_msms: bool,
    library_match_type: str,
    suspect_match: bool,
    is_candidate: bool,
    has_mz: bool,
) -> str:
    """Assign Schymanski et al. (2014) confidence level (never Level 1 without reference standard)."""
    if has_msms and library_match_type in {"inchikey", "smiles"}:
        return "Level 2a"
    if has_msms and (library_match_type == "name" or suspect_match):
        return "Level 2b"
    if is_candidate or suspect_match or has_name:
        return "Level 3"
    if has_formula:
        return "Level 4"
    if has_mz:
        return "Level 5"
    return "unclassified"


def _assign_source_domain(
    *,
    suspect_hit: dict[str, object] | None,
    categories: list[str],
    has_name: bool,
) -> str:
    if suspect_hit is not None:
        dom = _clean_text(suspect_hit.get("source_domain", ""))
        if dom:
            return dom
    if categories:
        if any(c == "pharmaceutical_or_personal_care_product" for c in categories):
            return "pharmaceutical_ppcp"
        return "environmental_pollutant"
    if has_name:
        return "endogenous_metabolite"
    return "unknown"


def _assign_confidence(
    is_candidate: bool,
    has_keyword_evidence: bool,
    library_match_type: str,
    has_msms_evidence: bool,
) -> str:
    if not is_candidate:
        return "none"
    if has_keyword_evidence and library_match_type in {"inchikey", "smiles"} and has_msms_evidence:
        return "high"
    if has_keyword_evidence and (library_match_type or has_msms_evidence):
        return "medium"
    return "low"


def screen_annotation_table(
    annotation_table: pd.DataFrame,
    library_table: pd.DataFrame,
    ion_mode: str | None = None,
    include_structural_alerts: bool = True,
    *,
    suspect_catalog: pd.DataFrame | None = None,
    mass_tolerance_ppm: float = 10.0,
) -> pd.DataFrame:
    """Screen one MS-DIAL annotation table against parsed MSP metadata and suspect catalog."""
    annotations = annotation_table.copy()
    annotations.columns = [str(column).strip() for column in annotations.columns]

    name_series = _series_or_empty(annotations, ["Metabolite name", "Name"])
    inchikey_series = _series_or_empty(annotations, ["INCHIKEY", "InChIKey", "InChI Key"])
    smiles_series = _series_or_empty(annotations, ["SMILES", "Smiles"])
    adduct_series = _series_or_empty(annotations, ["Adduct type", "Adduct", "Precursor type"])

    annotations["clean_metabolite_name"] = name_series.map(clean_msdial_metabolite_name)
    annotations["__normalized_name"] = annotations["clean_metabolite_name"].map(normalize_compound_name)
    annotations["__normalized_inchikey"] = inchikey_series.map(normalize_inchikey)
    annotations["__normalized_smiles"] = smiles_series.map(normalize_smiles)

    selected_ion_mode = _normalize_ion_mode(ion_mode)
    if selected_ion_mode is None:
        row_modes = adduct_series.map(_infer_ion_mode_from_adduct)
        annotations["ion_mode"] = row_modes.fillna("")
    else:
        annotations["ion_mode"] = selected_ion_mode

    library = _ensure_library_normalized_columns(library_table)
    library_indexes = {
        "inchikey": _build_library_index(library, "library_inchikey_normalized"),
        "smiles": _build_library_index(library, "library_smiles_normalized"),
        "name": _build_library_index(library, "library_name_normalized"),
    }

    suspects = suspect_catalog if suspect_catalog is not None else load_suspect_catalog()
    suspect_by_ik14: dict[str, dict[str, object]] = {}
    suspect_by_name: dict[str, dict[str, object]] = {}
    suspect_by_formula: dict[str, list[dict[str, object]]] = {}
    if not suspects.empty:
        for srec in suspects.to_dict("records"):
            ik14 = str(srec.get("__ik14", "") or "")
            if ik14 and ik14 not in suspect_by_ik14:
                suspect_by_ik14[ik14] = srec
            nm = str(srec.get("__name_norm", "") or "")
            if nm and nm not in suspect_by_name:
                suspect_by_name[nm] = srec
            fm = str(srec.get("__formula", "") or "")
            if fm:
                suspect_by_formula.setdefault(fm, []).append(srec)

    screening_rows: list[dict[str, object]] = []
    for row in annotations.to_dict("records"):
        library_match_type = ""
        matched_records: list[dict[str, object]] = []
        for match_type, key_column in (
            ("inchikey", "__normalized_inchikey"),
            ("smiles", "__normalized_smiles"),
            ("name", "__normalized_name"),
        ):
            key = row.get(key_column, "")
            if _is_missing_text(key):
                continue
            records = library_indexes[match_type].get(str(key), [])
            if records:
                library_match_type = match_type
                matched_records = records
                break

        library_summary = _summarize_library_records(matched_records)
        categories, evidence, has_keyword_evidence, structural_alerts = _classify_environmental_candidate(
            row, library_summary, include_structural_alerts
        )
        suspect_hit, suspect_basis = _match_suspect_row(
            row, suspect_by_ik14, suspect_by_name, suspect_by_formula, mass_tolerance_ppm
        )
        if suspect_hit is not None:
            s_cat = _clean_text(suspect_hit.get("environmental_category", ""))
            if s_cat and s_cat not in categories:
                categories.append(s_cat)
            evidence.append(
                f"suspect catalog ({suspect_basis}): {_clean_text(suspect_hit.get('compound_name', ''))}"
            )
            has_keyword_evidence = True

        source_domain = _assign_source_domain(
            suspect_hit=suspect_hit,
            categories=categories,
            has_name=bool(_clean_text(row.get("clean_metabolite_name", ""))),
        )
        is_candidate = bool(categories) or source_domain in {"environmental_pollutant", "pharmaceutical_ppcp"}
        msms_evidence = _has_msms_evidence(row)
        has_name = bool(_clean_text(row.get("clean_metabolite_name", "")))
        has_formula = bool(_clean_text(row.get("Formula", "")) or _clean_text(library_summary.get("library_formulas", "")))
        mz_raw = row.get("Average Mz") or row.get("Precursor m/z") or row.get("m/z")
        has_mz = pd.notna(pd.to_numeric(mz_raw, errors="coerce"))
        schymanski = _assign_schymanski_level(
            has_name=has_name,
            has_formula=has_formula,
            has_msms=msms_evidence,
            library_match_type=library_match_type,
            suspect_match=suspect_hit is not None,
            is_candidate=is_candidate,
            has_mz=has_mz,
        )
        if structural_alerts:
            evidence.append(f"structural alert(s): {', '.join(structural_alerts)}")
        screening_rows.append(
            {
                "library_match_type": library_match_type,
                **library_summary,
                "suspect_list_match": suspect_hit is not None,
                "suspect_match_basis": suspect_basis,
                "source_domain": source_domain,
                "schymanski_level": schymanski,
                "cas_rn": _clean_text(suspect_hit.get("cas_rn", "")) if suspect_hit else "",
                "comptox_dtxsid": _clean_text(suspect_hit.get("comptox_dtxsid", "")) if suspect_hit else "",
                "is_environmental_candidate": is_candidate,
                "environmental_category": combine_unique_values(categories),
                "structural_alerts": combine_unique_values(structural_alerts),
                "screening_confidence": _assign_confidence(
                    is_candidate, has_keyword_evidence, library_match_type, msms_evidence
                ),
                "screening_evidence": "; ".join(evidence),
            }
        )

    result = pd.concat([annotations.reset_index(drop=True), pd.DataFrame(screening_rows)], axis=1)
    internal_columns = [
        "__normalized_name",
        "__normalized_inchikey",
        "__normalized_smiles",
    ]
    return result.drop(columns=[column for column in internal_columns if column in result.columns])


def _sanitize_output_prefix(value: str) -> str:
    text = re.sub(r"[^A-Za-z0-9_.-]+", "_", value.strip())
    return text.strip("._") or "environmental_screening"


def _select_libraries(
    annotations: pd.DataFrame,
    ion_mode: str | None,
    msp_libraries: Sequence[str | Path] | None,
) -> tuple[list[Path], str | None]:
    selected_ion_mode = _normalize_ion_mode(ion_mode) or infer_ion_mode(annotations)
    if msp_libraries:
        return [Path(path) for path in msp_libraries], selected_ion_mode
    if selected_ion_mode is None:
        raise ValueError("Cannot infer ion mode. Provide --ion-mode or --msp-library.")
    return [DEFAULT_MSP_LIBRARIES[selected_ion_mode]], selected_ion_mode


def _summarize_source_classification(screened: pd.DataFrame) -> pd.DataFrame:
    """Summarize total annotated compounds and environmental source categories (feature + dedup)."""
    named = screened[screened["clean_metabolite_name"].astype(str).str.strip().ne("")].copy()
    ik_col = _series_or_empty(named, ["INCHIKEY", "InChIKey", "InChI Key"]).map(normalize_inchikey)
    dedup_key = ik_col.where(ik_col.ne(""), named["clean_metabolite_name"].astype(str).str.strip().str.casefold())
    named["_dedup_key"] = dedup_key
    named["_msms_ok"] = named.apply(_has_msms_evidence, axis=1)
    dedup = named.sort_values("_msms_ok", ascending=False).drop_duplicates("_dedup_key")

    rows: list[dict[str, object]] = [
        {
            "category": "total_features",
            "label": "全部质谱特征",
            "feature_count": int(len(screened)),
            "dedup_compound_count": int(len(dedup)),
            "msms_confirmed_compounds": int(dedup["_msms_ok"].sum()) if not dedup.empty else 0,
        },
        {
            "category": "annotated_named",
            "label": "有名称注释化合物",
            "feature_count": int(len(named)),
            "dedup_compound_count": int(len(dedup)),
            "msms_confirmed_compounds": int(dedup["_msms_ok"].sum()) if not dedup.empty else 0,
        },
        {
            "category": "environmental_candidate_total",
            "label": "环境暴露/外源候选合计",
            "feature_count": int(named["is_environmental_candidate"].sum()) if not named.empty else 0,
            "dedup_compound_count": int(dedup["is_environmental_candidate"].sum()) if not dedup.empty else 0,
            "msms_confirmed_compounds": int((dedup["is_environmental_candidate"] & dedup["_msms_ok"]).sum()) if not dedup.empty else 0,
        },
        {
            "category": "endogenous_or_other_named",
            "label": "其余有名称代谢物（内源性/脂质/未知分类）",
            "feature_count": int((~named["is_environmental_candidate"]).sum()) if not named.empty else 0,
            "dedup_compound_count": int((~dedup["is_environmental_candidate"]).sum()) if not dedup.empty else 0,
            "msms_confirmed_compounds": int((~dedup["is_environmental_candidate"] & dedup["_msms_ok"]).sum()) if not dedup.empty else 0,
        },
    ]
    cat_series = dedup.loc[dedup["is_environmental_candidate"], "environmental_category"].astype(str)
    feat_cat_series = named.loc[named["is_environmental_candidate"], "environmental_category"].astype(str)
    for category in sorted(ENVIRONMENTAL_CATEGORY_KEYWORDS):
        c_dedup = dedup[dedup["is_environmental_candidate"] & cat_series.str.contains(category, regex=False)]
        c_feat = named[named["is_environmental_candidate"] & feat_cat_series.str.contains(category, regex=False)]
        if len(c_feat) == 0:
            continue
        rows.append(
            {
                "category": f"env:{category}",
                "label": category,
                "feature_count": int(len(c_feat)),
                "dedup_compound_count": int(len(c_dedup)),
                "msms_confirmed_compounds": int(c_dedup["_msms_ok"].sum()),
            }
        )
    if "source_domain" in screened.columns:
        for domain, grp in named.groupby("source_domain", sort=True):
            d_grp = dedup[dedup["source_domain"] == domain]
            rows.append(
                {
                    "category": f"domain:{domain}",
                    "label": f"来源域: {domain}",
                    "feature_count": int(len(grp)),
                    "dedup_compound_count": int(len(d_grp)),
                    "msms_confirmed_compounds": int(d_grp["_msms_ok"].sum()) if not d_grp.empty else 0,
                }
            )
    if "schymanski_level" in screened.columns:
        for level, grp in named.groupby("schymanski_level", sort=True):
            d_grp = dedup[dedup["schymanski_level"] == level]
            rows.append(
                {
                    "category": f"schymanski:{level}",
                    "label": f"Schymanski {level}",
                    "feature_count": int(len(grp)),
                    "dedup_compound_count": int(len(d_grp)),
                    "msms_confirmed_compounds": int(d_grp["_msms_ok"].sum()) if not d_grp.empty else 0,
                }
            )
    return pd.DataFrame(rows)


def _compute_environmental_trajectories(
    candidates: pd.DataFrame,
    area_matrix_path: str | Path,
    sample_metadata_path: str | Path,
    group_order: Sequence[str] | None = None,
) -> pd.DataFrame:
    """Evaluate exploratory per-group detection rates and time trends for candidates without strict M05 QC deletion."""
    from scipy import stats

    meta_path = resolve_path(sample_metadata_path)
    mat_path = resolve_path(area_matrix_path)
    meta = pd.read_csv(meta_path, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    if not {"sample_id", "group", "sample_type"}.issubset(meta.columns):
        raise ValueError("sample_metadata 必须包含 sample_id、group、sample_type 列。")
    bio = meta[meta["sample_type"].astype(str).str.strip().eq("Sample")].copy()
    if "include" in bio.columns:
        bio = bio[~bio["include"].astype(str).str.strip().str.lower().isin(["false", "0", "no"])]
    if bio.empty:
        raise ValueError("sample_metadata 中无有效的 Sample 生物样本。")

    ordered_groups = list(dict.fromkeys(group_order or bio["group"].astype(str).str.strip().tolist()))
    ordered_groups = [g for g in ordered_groups if g and bio["group"].astype(str).str.strip().eq(g).any()]
    if len(ordered_groups) < 2:
        raise ValueError("环境暴露时间趋势分析需要至少 2 个有效生物分组。")

    id_col = None
    for cand_col in ("Alignment ID", "feature_id"):
        if cand_col in candidates.columns:
            id_col = cand_col
            break
    if not id_col:
        raise ValueError("候选表缺少 Alignment ID 或 feature_id 列。")
    cand_ids = set(candidates[id_col].astype(str).str.strip())
    if candidates.empty:
        base_cols = [
            "feature_id",
            "ion_mode",
            "clean_metabolite_name",
            "environmental_category",
            "screening_confidence",
            "msms_assigned",
            "interpretation_scope",
        ]
        group_cols = [
            col
            for g in ordered_groups
            for col in (f"{g}_n", f"{g}_detected_n", f"{g}_detection_rate", f"{g}_median_area", f"{g}_median_nonzero_area")
        ]
        return pd.DataFrame(columns=base_cols + group_cols + ["kruskal_p", "spearman_rho", "spearman_p", "trend_direction"])

    # Read only matching feature rows from potentially large peak area matrices cleanly in chunks.
    header = pd.read_csv(mat_path, nrows=0, encoding="utf-8-sig")
    mat_id_col = "Alignment ID" if "Alignment ID" in header.columns else ("feature_id" if "feature_id" in header.columns else header.columns[0])
    sample_cols = [s for s in bio["sample_id"].astype(str).str.strip().tolist() if s in header.columns]
    if not sample_cols:
        raise ValueError("area_matrix 中未找到与 sample_metadata 匹配的样本列。")
    usecols = [mat_id_col] + sample_cols
    matched_chunks = []
    for chunk in pd.read_csv(mat_path, usecols=usecols, chunksize=20000, dtype={mat_id_col: str}, encoding="utf-8-sig"):
        sub = chunk[chunk[mat_id_col].astype(str).str.strip().isin(cand_ids)]
        if not sub.empty:
            matched_chunks.append(sub)
    if not matched_chunks:
        return pd.DataFrame()
    mat = pd.concat(matched_chunks, ignore_index=True)
    mat[mat_id_col] = mat[mat_id_col].astype(str).str.strip()
    mat = mat.drop_duplicates(mat_id_col).set_index(mat_id_col)

    group_to_samples = {
        g: [s for s in bio.loc[bio["group"].astype(str).str.strip().eq(g), "sample_id"].astype(str).str.strip() if s in sample_cols]
        for g in ordered_groups
    }
    sample_order_index: list[tuple[str, int]] = []
    for idx, g in enumerate(ordered_groups):
        for s in group_to_samples[g]:
            sample_order_index.append((s, idx))

    rows: list[dict[str, object]] = []
    for rec in candidates.to_dict("records"):
        fid = str(rec.get(id_col, "")).strip()
        if fid not in mat.index:
            continue
        series = pd.to_numeric(mat.loc[fid, sample_cols], errors="coerce").fillna(0.0)
        entry: dict[str, object] = {
            "feature_id": fid,
            "ion_mode": rec.get("ion_mode", ""),
            "clean_metabolite_name": rec.get("clean_metabolite_name", ""),
            "environmental_category": rec.get("environmental_category", ""),
            "screening_confidence": rec.get("screening_confidence", ""),
            "msms_assigned": rec.get("MS/MS assigned", ""),
            "interpretation_scope": "exploratory_unfiltered_qc",
        }
        group_arrays: list[list[float]] = []
        group_medians: list[float] = []
        group_det_rates: list[float] = []
        for g in ordered_groups:
            cols = group_to_samples[g]
            vals = series.loc[cols].to_numpy(dtype=float) if cols else []
            det_mask = vals > 0
            det_n = int(det_mask.sum()) if len(vals) else 0
            det_rate = det_n / len(vals) if len(vals) else 0.0
            med_all = float(pd.Series(vals).median()) if len(vals) else 0.0
            med_pos = float(pd.Series(vals[det_mask]).median()) if det_n > 0 else 0.0
            entry[f"{g}_n"] = len(vals)
            entry[f"{g}_detected_n"] = det_n
            entry[f"{g}_detection_rate"] = round(det_rate, 4)
            entry[f"{g}_median_area"] = round(med_all, 3)
            entry[f"{g}_median_nonzero_area"] = round(med_pos, 3)
            group_arrays.append(vals.tolist())
            group_medians.append(med_all)
            group_det_rates.append(det_rate)

        nonempty_groups = [arr for arr in group_arrays if len(arr) > 0 and len(set(arr)) > 1]
        kruskal_p = float("nan")
        if len(nonempty_groups) >= 2 and all(len(a) > 0 for a in group_arrays):
            try:
                _, kruskal_p = stats.kruskal(*group_arrays)
            except Exception:
                kruskal_p = float("nan")
        x_ord = [idx for _, idx in sample_order_index]
        y_vals = [float(series[s]) for s, _ in sample_order_index]
        if len(set(y_vals)) > 1 and len(set(x_ord)) > 1:
            sp_rho, sp_p = stats.spearmanr(x_ord, y_vals)
        else:
            sp_rho, sp_p = 0.0, float("nan")

        max_det = max(group_det_rates, default=0.0)
        if max_det == 0.0:
            direction = "absent_in_samples"
        elif len(group_medians) >= 2 and all(group_medians[i] <= group_medians[i + 1] for i in range(len(group_medians) - 1)) and group_medians[-1] > group_medians[0]:
            direction = "monotonic_increasing_median"
        elif len(group_medians) >= 2 and all(group_medians[i] >= group_medians[i + 1] for i in range(len(group_medians) - 1)) and group_medians[-1] < group_medians[0]:
            direction = "monotonic_decreasing_median"
        elif len(group_det_rates) >= 2 and all(group_det_rates[i] <= group_det_rates[i + 1] for i in range(len(group_det_rates) - 1)) and group_det_rates[-1] > group_det_rates[0]:
            direction = "monotonic_increasing_detection"
        elif len(group_det_rates) >= 2 and all(group_det_rates[i] >= group_det_rates[i + 1] for i in range(len(group_det_rates) - 1)) and group_det_rates[-1] < group_det_rates[0]:
            direction = "monotonic_decreasing_detection"
        else:
            direction = "fluctuating"

        entry["kruskal_p"] = None if pd.isna(kruskal_p) else float(kruskal_p)
        entry["spearman_rho"] = None if pd.isna(sp_rho) else float(sp_rho)
        entry["spearman_p"] = None if pd.isna(sp_p) else float(sp_p)
        entry["trend_direction"] = direction
        rows.append(entry)
    return pd.DataFrame(rows)


def run_environmental_screening(
    annotation_table: str | Path,
    output_dir: str | Path = Path("outputs/environmental_screening"),
    ion_mode: str | None = None,
    msp_libraries: Sequence[str | Path] | None = None,
    output_prefix: str | None = None,
    include_structural_alerts: bool = True,
    area_matrix: str | Path | None = None,
    sample_metadata: str | Path | None = None,
    group_order: Sequence[str] | None = None,
    *,
    suspect_list_csv: str | Path | None = None,
    allow_without_msp: bool = False,
    mass_tolerance_ppm: float = 10.0,
) -> EnvironmentalScreeningResult:
    """Run screening and write both full, candidate-only, source-summary, and optional time-trend CSV outputs."""
    annotations = read_annotation_table(annotation_table)
    if allow_without_msp and not msp_libraries:
        selected_ion_mode = _normalize_ion_mode(ion_mode) or infer_ion_mode(annotations)
        libraries = []
        if selected_ion_mode and resolve_database_path(DEFAULT_MSP_LIBRARIES[selected_ion_mode].relative_to("database")).is_file():
            libraries = [read_msp_library(DEFAULT_MSP_LIBRARIES[selected_ion_mode])]
    else:
        library_paths, selected_ion_mode = _select_libraries(annotations, ion_mode, msp_libraries)
        libraries = [read_msp_library(path) for path in library_paths]
    library_table = pd.concat(libraries, ignore_index=True) if libraries else pd.DataFrame(columns=LIBRARY_COLUMNS)
    suspect_catalog = load_suspect_catalog(suspect_list_csv)

    screened = screen_annotation_table(
        annotations,
        library_table,
        ion_mode=selected_ion_mode,
        include_structural_alerts=include_structural_alerts,
        suspect_catalog=suspect_catalog,
        mass_tolerance_ppm=mass_tolerance_ppm,
    )
    candidates = screened[screened["is_environmental_candidate"]].copy()

    destination = resolve_path(output_dir)
    destination.mkdir(parents=True, exist_ok=True)
    prefix = output_prefix or Path(annotation_table).parent.name or Path(annotation_table).stem
    prefix = _sanitize_output_prefix(prefix)
    screened_path = destination / f"{prefix}_environmental_screening_results.csv"
    candidate_path = destination / f"{prefix}_environmental_pollutant_candidates.csv"
    source_summary_path = destination / f"{prefix}_source_classification_summary.csv"

    screened.to_csv(screened_path, index=False, encoding="utf-8-sig")
    candidates.to_csv(candidate_path, index=False, encoding="utf-8-sig")
    source_summary = _summarize_source_classification(screened)
    source_summary.to_csv(source_summary_path, index=False, encoding="utf-8-sig")

    trajectory_path_str: str | None = None
    if area_matrix is not None and sample_metadata is not None:
        trajectories = _compute_environmental_trajectories(
            candidates,
            area_matrix,
            sample_metadata,
            group_order=group_order,
        )
        trajectory_path = destination / f"{prefix}_environmental_exposure_trajectories.csv"
        trajectories.to_csv(trajectory_path, index=False, encoding="utf-8-sig")
        trajectory_path_str = str(trajectory_path)

    return EnvironmentalScreeningResult(
        total_features=len(screened),
        candidate_count=len(candidates),
        library_count=len(library_table),
        output_dir=str(destination),
        screened_table=str(screened_path),
        candidate_table=str(candidate_path),
        source_summary_table=str(source_summary_path),
        trajectory_table=trajectory_path_str,
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Screen environmental pollutant candidates from MS-DIAL annotation CSV files."
    )
    parser.add_argument("--annotation-table", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, default=Path("outputs/environmental_screening"))
    parser.add_argument("--ion-mode", choices=("pos", "neg", "positive", "negative"))
    parser.add_argument(
        "--msp-library",
        dest="msp_libraries",
        type=Path,
        action="append",
        help="Local MSP library. Repeat this option to provide multiple libraries.",
    )
    parser.add_argument("--output-prefix", help="Prefix for output CSV filenames.")
    parser.add_argument("--area-matrix", type=Path, help="Optional raw/MS-DIAL peak area matrix for exposure trajectories.")
    parser.add_argument("--sample-metadata", type=Path, help="Optional approved sample_metadata CSV for exposure trajectories.")
    parser.add_argument("--group-order", nargs="*", help="Ordered group names (e.g., A B C) for longitudinal exposure trends.")
    parser.add_argument(
        "--disable-structural-alerts",
        action="store_true",
        help="Use keyword/category evidence only and ignore simple structural alerts.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        result = run_environmental_screening(
            annotation_table=args.annotation_table,
            output_dir=args.output_dir,
            ion_mode=args.ion_mode,
            msp_libraries=args.msp_libraries,
            output_prefix=args.output_prefix,
            include_structural_alerts=not args.disable_structural_alerts,
            area_matrix=args.area_matrix,
            sample_metadata=args.sample_metadata,
            group_order=args.group_order,
        )
    except (FileNotFoundError, ValueError) as exc:
        print(f"Error: {exc}")
        return 1

    print(f"Screened features: {result.total_features}")
    print(f"Candidate features: {result.candidate_count}")
    print(f"Full table: {result.screened_table}")
    print(f"Candidate table: {result.candidate_table}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
