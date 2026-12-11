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
    r"^(?:no\s*ms2|no\s*ms/ms|without\s*ms2|w/o\s*ms2|ms1\s*match)\s*:\s*",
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
    text = MSDIAL_NAME_PREFIX_RE.sub("", text).strip()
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
) -> pd.DataFrame:
    """Screen one MS-DIAL annotation table against parsed MSP metadata."""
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
        is_candidate = bool(categories)
        msms_evidence = _has_msms_evidence(row)
        if structural_alerts:
            evidence.append(f"structural alert(s): {', '.join(structural_alerts)}")
        screening_rows.append(
            {
                "library_match_type": library_match_type,
                **library_summary,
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


def run_environmental_screening(
    annotation_table: str | Path,
    output_dir: str | Path = Path("outputs/environmental_screening"),
    ion_mode: str | None = None,
    msp_libraries: Sequence[str | Path] | None = None,
    output_prefix: str | None = None,
    include_structural_alerts: bool = True,
) -> EnvironmentalScreeningResult:
    """Run screening and write both full and candidate-only CSV outputs."""
    annotations = read_annotation_table(annotation_table)
    library_paths, selected_ion_mode = _select_libraries(annotations, ion_mode, msp_libraries)
    libraries = [read_msp_library(path) for path in library_paths]
    library_table = pd.concat(libraries, ignore_index=True) if libraries else pd.DataFrame(columns=LIBRARY_COLUMNS)

    screened = screen_annotation_table(
        annotations,
        library_table,
        ion_mode=selected_ion_mode,
        include_structural_alerts=include_structural_alerts,
    )
    candidates = screened[screened["is_environmental_candidate"]].copy()

    destination = resolve_path(output_dir)
    destination.mkdir(parents=True, exist_ok=True)
    prefix = output_prefix or Path(annotation_table).parent.name or Path(annotation_table).stem
    prefix = _sanitize_output_prefix(prefix)
    screened_path = destination / f"{prefix}_environmental_screening_results.csv"
    candidate_path = destination / f"{prefix}_environmental_pollutant_candidates.csv"

    screened.to_csv(screened_path, index=False, encoding="utf-8-sig")
    candidates.to_csv(candidate_path, index=False, encoding="utf-8-sig")

    return EnvironmentalScreeningResult(
        total_features=len(screened),
        candidate_count=len(candidates),
        library_count=len(library_table),
        output_dir=str(destination),
        screened_table=str(screened_path),
        candidate_table=str(candidate_path),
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
