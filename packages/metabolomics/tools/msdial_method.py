"""管理经过校验的 MS-DIAL 运行方法文件。"""

from __future__ import annotations

from pathlib import Path
from typing import Literal, Mapping

from i18n import t as _t
from storage_paths import resolve_database_path


Polarity = Literal["pos", "neg"]

DEFAULT_METHOD_FILE = Path("database/msdial_methods/lcms_dda_positive_annotation.txt")
DEFAULT_METHOD_FILES: dict[Polarity, Path] = {
    "pos": Path("database/msdial_methods/lcms_dda_positive_annotation.txt"),
    "neg": Path("database/msdial_methods/lcms_dda_negative_annotation.txt"),
}
DEFAULT_MSP_FILES: dict[Polarity, Path] = {
    "pos": Path("database/msdial_lib/MSMS-Public_experimentspectra-pos-VS19.msp"),
    "neg": Path("database/msdial_lib/MSMS-Public_experimentspectra-neg-VS19.msp"),
}
DEFAULT_ADDUCT_IONS: dict[Polarity, str] = {
    "pos": "[M+H]+,[M+Na]+,[M+NH4]+,[M+K]+,[M+Li]+,[M+H-H2O]+,[2M+H]+",
    "neg": "[M-H]-,[M+H2O-H]-,[M+Cl]-,[M+HCOO]-,[M+CH3COO]-,[2M-H]-",
}
ION_MODE_VALUES: dict[Polarity, str] = {"pos": "Positive", "neg": "Negative"}
SUPPORTED_TARGET_OMICS = ("Metabolomics",)
RUNTIME_METHOD_FILENAME = "method_used.txt"
ALLOWED_RUNTIME_METHOD_OVERRIDES = frozenset(
    {
        "Ion mode",
        "Target omics",
        "Searched adduct ions",
        "Msp file path",
        "Alignment reference file ID",
    }
)


def select_method_file(
    polarity: Polarity | None,
    method_file: str | Path | None = None,
) -> Path:
    """Select an explicit template or the project template for one polarity."""
    if method_file is not None:
        return Path(method_file)
    if polarity is None:
        return resolve_database_path(DEFAULT_METHOD_FILE)
    if polarity not in DEFAULT_METHOD_FILES:
        raise ValueError(f"不支持的离子模式：{polarity!r}。请选择 pos 或 neg。")
    return resolve_database_path(DEFAULT_METHOD_FILES[polarity])


def read_method_settings(method_file: str | Path) -> dict[str, str]:
    """Read method settings as case-insensitive key/value pairs."""
    method = Path(method_file)
    settings: dict[str, str] = {}
    for raw_line in method.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or ":" not in line:
            continue
        key, value = line.split(":", 1)
        settings[key.strip().lower()] = value.split("#", 1)[0].strip()
    return settings


# Retain the previous private name for callers that already imported it.
_read_method_settings = read_method_settings


def infer_method_polarity(method_file: str | Path) -> Polarity:
    """Infer the project polarity name from one MS-DIAL method file."""
    method = Path(method_file)
    if not method.is_file() or method.stat().st_size == 0:
        raise FileNotFoundError(f"MS-DIAL 方法文件不存在或为空：{method}")
    ion_mode = read_method_settings(method).get("ion mode", "").lower()
    if ion_mode == "positive":
        return "pos"
    if ion_mode == "negative":
        return "neg"
    raise ValueError(f"方法文件缺少有效的 Ion mode：{method}")


def normalize_target_omics(target_omics: str) -> str:
    """Normalize and validate the currently supported target omics."""
    lookup = {value.lower(): value for value in SUPPORTED_TARGET_OMICS}
    normalized = lookup.get(str(target_omics).strip().lower())
    if normalized is None:
        supported = ", ".join(SUPPORTED_TARGET_OMICS)
        raise ValueError(f"暂不支持 Target omics={target_omics!r}；当前仅支持：{supported}。")
    return normalized


def validate_alignment_reference_file_id(value: int) -> int:
    """Require a non-negative MS-DIAL alignment reference file ID."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError("Alignment reference file ID 必须是大于或等于 0 的整数。")
    return value


def write_runtime_method(
    template_file: str | Path,
    output_file: str | Path,
    overrides: Mapping[str, str | int],
) -> Path:
    """Copy a method template and replace only explicitly allowed settings."""
    template = Path(template_file).resolve()
    if not template.is_file() or template.stat().st_size == 0:
        raise FileNotFoundError(_t(f"MS-DIAL 方法模板不存在或为空：{template}", f"MS-DIAL method template is missing or empty: {template}"))

    destination = Path(output_file).resolve()
    if destination == template:
        raise ValueError(_t("运行时 method 不能覆盖基准模板。", "Runtime method file cannot overwrite the baseline template."))
    if destination.exists():
        raise FileExistsError(_t(f"运行时 method 已存在：{destination}", f"Runtime method file already exists: {destination}"))

    canonical_keys = {key.lower(): key for key in ALLOWED_RUNTIME_METHOD_OVERRIDES}
    normalized_overrides: dict[str, str] = {}
    invalid_keys: list[str] = []
    for raw_key, raw_value in overrides.items():
        canonical_key = canonical_keys.get(str(raw_key).strip().lower())
        if canonical_key is None:
            invalid_keys.append(str(raw_key))
            continue
        value = str(raw_value).strip()
        if not value or "\n" in value or "\r" in value:
            raise ValueError(f"method 参数 {canonical_key} 的值无效。")
        normalized_overrides[canonical_key] = value

    if invalid_keys:
        allowed = ", ".join(sorted(ALLOWED_RUNTIME_METHOD_OVERRIDES))
        invalid = ", ".join(sorted(invalid_keys))
        raise ValueError(f"不允许修改 method 参数：{invalid}。允许的参数：{allowed}。")
    if not normalized_overrides:
        raise ValueError("至少需要提供一个运行时 method 参数。")

    matched_counts = {key: 0 for key in normalized_overrides}
    rendered_lines: list[str] = []
    for line in template.read_text(encoding="utf-8-sig").splitlines():
        stripped = line.lstrip()
        if stripped.startswith("#") or ":" not in line:
            rendered_lines.append(line)
            continue

        raw_key, raw_value = line.split(":", 1)
        canonical_key = canonical_keys.get(raw_key.strip().lower())
        if canonical_key not in normalized_overrides:
            rendered_lines.append(line)
            continue

        matched_counts[canonical_key] += 1
        inline_comment = ""
        if "#" in raw_value:
            _, comment = raw_value.split("#", 1)
            inline_comment = f" # {comment.strip()}"
        rendered_lines.append(
            f"{raw_key}: {normalized_overrides[canonical_key]}{inline_comment}"
        )

    missing = [key for key, count in matched_counts.items() if count == 0]
    duplicated = [key for key, count in matched_counts.items() if count > 1]
    if missing:
        raise ValueError(f"方法模板缺少可配置字段：{', '.join(sorted(missing))}")
    if duplicated:
        raise ValueError(f"方法模板包含重复字段：{', '.join(sorted(duplicated))}")

    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text("\n".join(rendered_lines) + "\n", encoding="utf-8")
    return destination


def create_runtime_method(
    template_file: str | Path,
    output_file: str | Path,
    polarity: Polarity,
    target_omics: str = "Metabolomics",
    alignment_reference_file_id: int = 0,
) -> Path:
    """Create one reproducible method with polarity-linked adducts and MSP library."""
    if polarity not in DEFAULT_METHOD_FILES:
        raise ValueError(f"不支持的离子模式：{polarity!r}。请选择 pos 或 neg。")
    normalized_target = normalize_target_omics(target_omics)
    reference_id = validate_alignment_reference_file_id(alignment_reference_file_id)
    msp_path = resolve_database_path(DEFAULT_MSP_FILES[polarity])
    overrides = {
        "Ion mode": ION_MODE_VALUES[polarity],
        "Target omics": normalized_target,
        "Searched adduct ions": DEFAULT_ADDUCT_IONS[polarity],
        "Msp file path": str(msp_path if msp_path.exists() else DEFAULT_MSP_FILES[polarity]),
        "Alignment reference file ID": reference_id,
    }
    return write_runtime_method(template_file, output_file, overrides)


def validate_method_file(method_file: str | Path) -> Path:
    """Validate settings and the configured local MSP library."""
    method = Path(method_file).resolve()
    if not method.is_file() or method.stat().st_size == 0:
        raise FileNotFoundError(f"MS-DIAL 方法文件不存在或为空：{method}")

    settings = read_method_settings(method)
    required = {
        "acquisition type": "DDA",
        "together with alignment": "true",
    }
    missing = [
        f"{key}: {value}"
        for key, value in required.items()
        if settings.get(key, "").lower() != value.lower()
    ]
    if settings.get("ion mode", "").lower() not in {"positive", "negative"}:
        missing.append("Ion mode: Positive/Negative")
    if missing:
        raise ValueError(f"方法文件缺少必要设置：{', '.join(missing)}")

    msp_file = (
        settings.get("msp file path")
        or settings.get("mspfilepath")
        or settings.get("msp file")
    )
    if not msp_file:
        raise ValueError("MS-DIAL method file does not configure an MSP library: MSP file")
    msp_path = Path(msp_file)
    if not msp_path.is_absolute():
        db_candidate = resolve_database_path(msp_path)
        project_relative = Path.cwd() / msp_path
        method_relative = method.parent / msp_path
        if db_candidate.exists():
            msp_path = db_candidate
        elif project_relative.exists():
            msp_path = project_relative
        else:
            msp_path = method_relative
    msp_path = msp_path.resolve()
    if not msp_path.is_file() or msp_path.suffix.lower() != ".msp" or msp_path.stat().st_size == 0:
        raise FileNotFoundError(f"Invalid MSP library configured in method file: {msp_path}")
    return method


__all__ = [
    "ALLOWED_RUNTIME_METHOD_OVERRIDES",
    "DEFAULT_ADDUCT_IONS",
    "DEFAULT_METHOD_FILE",
    "DEFAULT_METHOD_FILES",
    "DEFAULT_MSP_FILES",
    "ION_MODE_VALUES",
    "Polarity",
    "RUNTIME_METHOD_FILENAME",
    "SUPPORTED_TARGET_OMICS",
    "_read_method_settings",
    "create_runtime_method",
    "infer_method_polarity",
    "normalize_target_omics",
    "read_method_settings",
    "select_method_file",
    "validate_alignment_reference_file_id",
    "validate_method_file",
    "write_runtime_method",
]
