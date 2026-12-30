"""配置共享输入、输出和谱库路径，适配本地工作区与 OpenResearch 容器挂载。"""

from __future__ import annotations

import os
import time
from pathlib import Path

from dotenv import load_dotenv

from i18n import t as _t


PACKAGE_ROOT = Path(__file__).resolve().parent
LOCAL_OUTPUTS_ROOT = PACKAGE_ROOT / "outputs"
load_dotenv(PACKAGE_ROOT / ".env", override=False)


def get_project_root() -> Path:
    """支持通过 ORX_METABOLOMICS_PROJECT_ROOT 将默认相对路径绑定到当前 OpenResearch 项目。"""
    configured = os.environ.get("ORX_METABOLOMICS_PROJECT_ROOT", "").strip()
    if configured:
        return Path(os.path.expandvars(configured)).expanduser().resolve()
    return PACKAGE_ROOT


PROJECT_ROOT = PACKAGE_ROOT


def _raw_path(value: str | Path) -> Path:
    path = Path(os.path.expandvars(str(value))).expanduser()
    if os.name == "nt" and (path.drive or path.root) and not path.is_absolute():
        raise ValueError(
            _t(
                "带盘符的路径必须完整，例如 E:/data；不能使用 E:data 或 /data。",
                "Paths with a drive letter must be complete (e.g., E:/data); E:data or /data is not allowed.",
            )
        )
    return path


def get_database_root() -> Path:
    """谱库与参考库根目录：优先 METABOLOMICS_DATABASE_DIR，默认使用包内 database/。"""
    configured = os.environ.get("METABOLOMICS_DATABASE_DIR", "").strip()
    if configured:
        return _raw_path(configured).resolve()
    return (PACKAGE_ROOT / "database").resolve()


def resolve_database_path(value: str | Path) -> Path:
    """解析数据库相对路径（可带或不带 database/ 前缀），优先命中外部数据库目录。"""
    raw = _raw_path(value)
    if raw.is_absolute():
        return raw.resolve()
    rel = raw.as_posix()
    sub = rel[len("database/"):] if rel.startswith("database/") else rel
    configured_root = get_database_root()
    candidate = (configured_root / sub).resolve()
    if candidate.exists():
        return candidate
    if sub.startswith("msdial_lib/"):
        flat_candidate = (configured_root / Path(sub).name).resolve()
        if flat_candidate.exists():
            return flat_candidate
    fallback = (PACKAGE_ROOT / "database" / sub).resolve()
    if fallback.exists():
        return fallback
    return candidate


def get_output_root() -> Path:
    """默认当前项目 outputs/；显式配置 METABOLOMICS_OUTPUT_ROOT 时写入指定目录。"""
    configured = os.environ.get("METABOLOMICS_OUTPUT_ROOT", "").strip()
    base_root = get_project_root()
    default_outputs = base_root / "outputs"
    path = _raw_path(configured) if configured else default_outputs
    root = (path if path.is_absolute() else base_root / path).resolve()
    if root == Path(root.anchor):
        raise ValueError(
            _t(
                "METABOLOMICS_OUTPUT_ROOT 必须为独立结果目录，不能是磁盘根目录。",
                "METABOLOMICS_OUTPUT_ROOT must be a dedicated output directory, not a drive root.",
            )
        )
    if PACKAGE_ROOT.is_relative_to(root) or base_root.is_relative_to(root):
        if root != base_root:
            raise ValueError(
                _t(
                    "METABOLOMICS_OUTPUT_ROOT 必须为独立结果目录，不能是项目的上级目录。",
                    "METABOLOMICS_OUTPUT_ROOT must be a dedicated output directory, not a parent of the project.",
                )
            )
    if os.name == "nt" and not Path(root.anchor).exists():
        raise FileNotFoundError(
            _t(
                f"输出磁盘不可访问：{root.anchor}；请连接磁盘或检查盘符。",
                f"Output drive is inaccessible: {root.anchor}; connect the drive or check the drive letter.",
            )
        )
    return root


def resolve_path(value: str | Path) -> Path:
    """普通相对路径基于活动项目目录；相对 outputs/ 与 database/ 分别映射到结果根与库根。"""
    path = _raw_path(value)
    if path.is_absolute():
        return path.resolve()
    posix = path.as_posix()
    if posix == "database" or posix.startswith("database/"):
        sub = "" if posix == "database" else posix[len("database/"):]
        return resolve_database_path(sub) if sub else get_database_root()
    base_root = get_project_root()
    local = (base_root / path).resolve()
    project_outputs = (base_root / "outputs").resolve()
    if local.is_relative_to(project_outputs):
        return (get_output_root() / local.relative_to(project_outputs)).resolve()
    if local.is_relative_to(LOCAL_OUTPUTS_ROOT.resolve()):
        return (get_output_root() / local.relative_to(LOCAL_OUTPUTS_ROOT.resolve())).resolve()
    return local


def _split_roots(raw: str) -> list[str]:
    if not raw.strip():
        return []
    entries: list[str] = []
    for chunk in raw.split(";"):
        chunk = chunk.strip()
        if not chunk:
            continue
        if os.name != "nt" and ":" in chunk and not chunk.startswith("/"):
            entries.extend(item.strip() for item in chunk.split(":") if item.strip())
        elif os.name != "nt" and ":" in chunk and chunk.count(":") > 1:
            entries.extend(item.strip() for item in chunk.split(":") if item.strip())
        else:
            entries.append(chunk)
    return entries


def input_roots() -> tuple[Path, ...]:
    """项目、结果根目录、数据库根目录及额外授权数据目录可作为工具输入。"""
    base_root = get_project_root()
    roots = [base_root, PACKAGE_ROOT, get_output_root(), get_database_root()]
    for item in _split_roots(os.environ.get("METABOLOMICS_INPUT_ROOTS", "")):
        path = _raw_path(item)
        roots.append((path if path.is_absolute() else base_root / path).resolve())
    return tuple(dict.fromkeys(roots))


def resolve_input_path(value: str | Path) -> Path:
    path = resolve_path(value)
    if not any(path.is_relative_to(root) for root in input_roots()):
        raise ValueError(
            _t(
                f"输入路径必须位于项目目录内或 METABOLOMICS_INPUT_ROOTS 配置的数据目录内：{value}",
                f"Input path must be inside the project directory or a directory configured in METABOLOMICS_INPUT_ROOTS: {value}",
            )
        )
    return path


def resolve_output_path(value: str | Path, *, allow_root: bool = False) -> Path:
    path = resolve_path(value)
    roots = (get_output_root(), (get_project_root() / "outputs").resolve(), LOCAL_OUTPUTS_ROOT.resolve())
    if not any(path.is_relative_to(root) and (allow_root or path != root) for root in roots):
        raise ValueError(
            _t(
                f"输出必须位于 outputs/ 或 METABOLOMICS_OUTPUT_ROOT 下的独立子目录：{value}",
                f"Output must be a dedicated subdirectory under outputs/ or METABOLOMICS_OUTPUT_ROOT: {value}",
            )
        )
    return path


def portable_path(value: str | Path) -> str:
    """项目内保留相对路径，外部目录保留绝对路径。"""
    path = resolve_path(value)
    base_root = get_project_root()
    default_outputs = (base_root / "outputs").resolve()
    if path.is_relative_to(base_root):
        if not path.is_relative_to(default_outputs) or get_output_root() == default_outputs:
            return path.relative_to(base_root).as_posix()
    return path.as_posix()


_WINDOWS_LOCK_ERRORS = {5, 32}


def _is_retryable_lock_error(exc: OSError) -> bool:
    return isinstance(exc, PermissionError) or getattr(exc, "winerror", None) in _WINDOWS_LOCK_ERRORS


def safe_replace(
    src: str | Path,
    dst: str | Path,
    *,
    retries: int = 8,
    base_delay: float = 0.025,
    max_delay: float = 0.1,
) -> None:
    """跨平台原子替换：对 Windows 文件只读/杀软扫描导致的短暂锁冲突做短退避重试。"""
    src_path = Path(src)
    dst_path = Path(dst)
    attempts = max(1, int(retries))
    for attempt in range(attempts):
        try:
            os.replace(src_path, dst_path)
            return
        except OSError as exc:
            if not _is_retryable_lock_error(exc) or attempt + 1 >= attempts:
                raise
            time.sleep(min(max_delay, base_delay * (1.5 ** attempt)))


def safe_unlink(
    path: str | Path,
    *,
    missing_ok: bool = True,
    retries: int = 8,
    base_delay: float = 0.025,
    max_delay: float = 0.1,
) -> None:
    """跨平台安全删除：对 Windows 短暂文件占用做短退避重试。"""
    target = Path(path)
    attempts = max(1, int(retries))
    for attempt in range(attempts):
        try:
            target.unlink(missing_ok=missing_ok)
            return
        except OSError as exc:
            if not _is_retryable_lock_error(exc) or attempt + 1 >= attempts:
                raise
            time.sleep(min(max_delay, base_delay * (1.5 ** attempt)))
