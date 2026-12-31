"""多厂商质谱原始数据转码（Thermo 原生快路径 + Wine ProteoWizard 容器兜底）。"""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from typing import Literal, Sequence

import pandas as pd
from dotenv import load_dotenv

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from i18n import t as _t
from storage_paths import resolve_path


CentroidMode = Literal["vendor", "cwt", "none"]
ConverterBackend = Literal["auto", "thermo_native", "msconvert_local", "pwiz_wine_container"]

SUPPORTED_RAW_FILE_SUFFIXES = frozenset({".raw", ".wiff", ".wiff2", ".lcd"})
SUPPORTED_RAW_DIR_SUFFIXES = frozenset({".d", ".raw"})
ALL_SUPPORTED_RAW_SUFFIXES = SUPPORTED_RAW_FILE_SUFFIXES | SUPPORTED_RAW_DIR_SUFFIXES
DEFAULT_PWIZ_DOCKER_IMAGE = "proteowizard/pwiz-skyline-i-agree-to-the-vendor-licenses:latest"
DEFAULT_PWIZ_MEMORY_LIMIT = "12g"
DEFAULT_PWIZ_TIMEOUT_SECONDS = 3600


@dataclass
class ConversionResult:
    """记录单个原始样本的转码结果与调度后端。"""

    input_file: str
    output_file: str
    status: str
    elapsed_seconds: float
    return_code: int | None
    message: str
    backend: str = ""


def resolve_thermorawfileparser_path(explicit_path: str | Path | None = None) -> Path | None:
    """探测原生 Linux/跨平台 ThermoRawFileParser 可执行文件或包装器。"""
    load_dotenv()
    configured = explicit_path or os.getenv("THERMORAWFILEPARSER_PATH")
    if configured:
        executable = Path(configured).expanduser()
        if not executable.is_file():
            raise FileNotFoundError(f"未找到 ThermoRawFileParser：{executable}")
        return executable.resolve()
    for candidate in ("ThermoRawFileParser", "thermorawfileparser", "/opt/thermorawfileparser/ThermoRawFileParser"):
        found = shutil.which(candidate) if "/" not in candidate else (candidate if Path(candidate).is_file() else None)
        if found:
            return Path(found).resolve()
    return None


def resolve_msconvert_path(explicit_path: str | Path | None = None) -> Path:
    """从命令行参数或环境变量获取 msconvert 可执行文件路径。"""
    load_dotenv()
    configured_path = explicit_path or os.getenv("MSCONVERT_PATH")
    if not configured_path:
        raise ValueError(
            "未配置 MSCONVERT_PATH，且未能使用 Thermo 原生或 Wine 容器路径。"
            "若仅需分析已导出格式，请先导出 .mzML 后直接导入。"
        )
    executable = Path(configured_path).expanduser()
    if not executable.is_file():
        raise FileNotFoundError(f"未找到 msconvert 可执行文件：{executable}")
    return executable.resolve()


def resolve_pwiz_docker_image() -> str | None:
    """返回可用的 ProteoWizard Wine 容器镜像名（未禁用且宿主具备 docker 时）。"""
    load_dotenv()
    disabled = os.getenv("PWIZ_DOCKER_DISABLED", "").strip().lower() in {"1", "true", "yes"}
    if disabled:
        return None
    if not shutil.which("docker"):
        return None
    image = os.getenv("PWIZ_DOCKER_IMAGE", DEFAULT_PWIZ_DOCKER_IMAGE).strip()
    return image or None


def is_supported_raw_input(path: Path) -> bool:
    suffix = path.suffix.lower()
    if path.is_dir():
        return suffix in SUPPORTED_RAW_DIR_SUFFIXES
    if path.is_file():
        return suffix in SUPPORTED_RAW_FILE_SUFFIXES
    return False


def discover_raw_files(input_dir: str | Path) -> list[Path]:
    """发现输入目录第一层中的厂商原始样本（.raw/.d/.wiff/.wiff2/.lcd）。"""
    directory = resolve_path(input_dir)
    if not directory.is_dir():
        raise NotADirectoryError(f"输入目录不存在：{directory}")

    raw_items = [
        path.resolve()
        for path in directory.iterdir()
        if is_supported_raw_input(path)
    ]
    return sorted(raw_items, key=lambda path: path.name.lower())


def build_thermorawfileparser_command(
    executable: str | Path,
    input_file: str | Path,
    output_dir: str | Path,
    centroid: CentroidMode = "vendor",
) -> list[str]:
    """构建原生 Linux ThermoRawFileParser 参数，无 Wine 开销。"""
    command = [
        str(executable),
        f"-i={input_file}",
        f"-o={output_dir}",
        "-f=2",
    ]
    if centroid == "none":
        command.append("-p")
    return command


def build_msconvert_command(
    executable: str | Path,
    input_file: str | Path,
    output_dir: str | Path,
    centroid: CentroidMode = "vendor",
) -> list[str]:
    """构建 msconvert 参数列表，避免通过 shell 拼接命令字符串。"""
    command = [
        str(executable),
        str(input_file),
        "--mzML",
        "--mz64",
        "--inten32",
        "--zlib",
    ]
    if centroid != "none":
        command.extend(["--filter", f"peakPicking {centroid} msLevel=1-"])
    command.extend(["--outdir", str(output_dir)])
    return command


def build_pwiz_container_command(
    image: str,
    input_root: Path,
    relative_names: Sequence[str],
    output_dir: Path,
    centroid: CentroidMode = "vendor",
    memory_limit: str = DEFAULT_PWIZ_MEMORY_LIMIT,
) -> list[str]:
    """构建按批次挂载运行、完后立即销毁（--rm）的 Wine ProteoWizard 容器命令。"""
    command = [
        "docker",
        "run",
        "--rm",
        "--platform=linux/amd64",
        f"--memory={memory_limit}",
        "--network=none",
        "-e",
        "WINEDEBUG=-all",
        "-v",
        f"{input_root.resolve()}:/data:ro",
        "-v",
        f"{output_dir.resolve()}:/out:rw",
    ]
    if hasattr(os, "getuid") and hasattr(os, "getgid"):
        command.extend(["-u", f"{os.getuid()}:{os.getgid()}"])
    command.append(image)
    command.extend(["wine", "msconvert"])
    for rel in relative_names:
        command.append(f"/data/{rel}")
    command.extend(["--mzML", "--mz64", "--inten32", "--zlib"])
    if centroid != "none":
        command.extend(["--filter", f"peakPicking {centroid} msLevel=1-"])
    command.extend(["--outdir", "/out"])
    return command


def _select_backend_for_item(
    source: Path,
    explicit_msconvert: str | Path | None = None,
    explicit_thermo: str | Path | None = None,
) -> tuple[ConverterBackend, Path | str]:
    """Windows 优先本机原生 msconvert.exe；Linux 单文件 Thermo .raw 优先 ThermoRawFileParser，其余走 msconvert 或 Wine 容器。"""
    configured_msconvert = explicit_msconvert or os.getenv("MSCONVERT_PATH")
    if os.name == "nt":
        if configured_msconvert:
            return "msconvert_local", resolve_msconvert_path(configured_msconvert)
        which_msconvert = shutil.which("msconvert")
        if which_msconvert:
            return "msconvert_local", Path(which_msconvert).resolve()
        if source.is_file() and source.suffix.lower() == ".raw":
            thermo = resolve_thermorawfileparser_path(explicit_thermo)
            if thermo is not None:
                return "thermo_native", thermo
        raise ValueError(
            f"当前 Windows 环境未发现 ProteoWizard msconvert.exe，无法转码 {source.name}。"
            "请在工作台“环境”面板定位 msconvert.exe，或在仪器工作站导出 .mzML 后直接导入。"
        )
    if source.is_file() and source.suffix.lower() == ".raw":
        thermo = resolve_thermorawfileparser_path(explicit_thermo)
        if thermo is not None:
            return "thermo_native", thermo
    if configured_msconvert:
        return "msconvert_local", resolve_msconvert_path(configured_msconvert)
    image = resolve_pwiz_docker_image()
    if image:
        return "pwiz_wine_container", image
    raise ValueError(
        f"当前环境未就绪：{source.name} 无法转码。"
        "Thermo .raw 请安装 ThermoRawFileParser；Agilent .d / SCIEX .wiff / Shimadzu .lcd 等请配置 Wine ProteoWizard 容器或 MSCONVERT_PATH。"
        "若使用 Waters UNIFI 等暂不支持格式，请先在仪器工作站导出 .mzML 后直接导入。"
    )


def convert_raw_file(
    input_file: str | Path,
    output_dir: str | Path,
    executable: str | Path | None = None,
    centroid: CentroidMode = "vendor",
    overwrite: bool = False,
) -> ConversionResult:
    """转换单个原始样本（支持多厂商与双路路由），并校验 mzML 是否有效生成。"""
    source = resolve_path(input_file)
    destination_dir = resolve_path(output_dir)
    destination_dir.mkdir(parents=True, exist_ok=True)
    output_file = destination_dir / f"{source.stem}.mzML"

    if not source.exists() or not is_supported_raw_input(source):
        raise FileNotFoundError(
            f"不支持或不存在的原始数据：{source}。支持格式：.raw（单文件或目录）、.d、.wiff、.wiff2、.lcd；"
            "其他厂商格式（如 Waters UNIFI）请先导出为 .mzML 后直接导入。"
        )

    if output_file.exists() and not overwrite:
        return ConversionResult(
            str(source), str(output_file), "skipped", 0.0, None, "输出已存在，已跳过。", backend="cached"
        )

    if output_file.exists():
        output_file.unlink()

    if executable is not None:
        exe_path = Path(executable).expanduser().resolve()
        if "thermo" in exe_path.name.lower() and source.is_file() and source.suffix.lower() == ".raw":
            backend: ConverterBackend = "thermo_native"
            target: Path | str = exe_path
        else:
            backend = "msconvert_local"
            target = exe_path
    else:
        backend, target = _select_backend_for_item(source)

    if backend == "thermo_native":
        command = build_thermorawfileparser_command(target, source, destination_dir, centroid)
    elif backend == "msconvert_local":
        command = build_msconvert_command(target, source, destination_dir, centroid)
    else:
        command = build_pwiz_container_command(
            str(target), source.parent, [source.name], destination_dir, centroid
        )

    timeout_seconds = int(os.getenv("PWIZ_TIMEOUT_SECONDS", str(DEFAULT_PWIZ_TIMEOUT_SECONDS)))
    started_at = time.perf_counter()
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout_seconds,
        )
    except subprocess.TimeoutExpired:
        elapsed = round(time.perf_counter() - started_at, 3)
        return ConversionResult(
            str(source), str(output_file), "failed", elapsed, None,
            f"转码超时（超过 {timeout_seconds} 秒已强制终止）。", backend=backend,
        )
    except OSError as exc:
        elapsed = round(time.perf_counter() - started_at, 3)
        return ConversionResult(str(source), str(output_file), "failed", elapsed, None, str(exc), backend=backend)

    elapsed = round(time.perf_counter() - started_at, 3)
    output_is_valid = output_file.is_file() and output_file.stat().st_size > 0
    if completed.returncode == 0 and output_is_valid:
        message = completed.stdout.strip() or "转换成功。"
        return ConversionResult(str(source), str(output_file), "success", elapsed, 0, message, backend=backend)

    message = completed.stderr.strip() or completed.stdout.strip() or "未生成有效的 mzML 文件。"
    return ConversionResult(
        str(source), str(output_file), "failed", elapsed, completed.returncode, message, backend=backend
    )


def convert_batch(
    raw_files: Sequence[str | Path],
    output_dir: str | Path,
    executable: str | Path | None = None,
    centroid: CentroidMode = "vendor",
    overwrite: bool = False,
) -> pd.DataFrame:
    """批量转码：Thermo 单文件走原生快路径，多厂商走按目录批处理的 Wine 容器或本地 msconvert。"""
    destination_dir = resolve_path(output_dir)
    destination_dir.mkdir(parents=True, exist_ok=True)

    results: list[ConversionResult] = []
    container_batches: dict[tuple[Path, str], list[Path]] = {}

    for index, raw_item in enumerate(raw_files, start=1):
        source = resolve_path(raw_item)
        output_file = destination_dir / f"{source.stem}.mzML"
        if not source.exists() or not is_supported_raw_input(source):
            raise FileNotFoundError(
                f"不支持或不存在的原始数据：{source}。支持格式：.raw、.d、.wiff、.wiff2、.lcd。"
            )
        if output_file.exists() and not overwrite:
            results.append(
                ConversionResult(
                    str(source), str(output_file), "skipped", 0.0, None, "输出已存在，已跳过。", backend="cached"
                )
            )
            continue

        if executable is None:
            backend, target = _select_backend_for_item(source)
            if backend == "pwiz_wine_container":
                container_batches.setdefault((source.parent.resolve(), str(target)), []).append(source)
                continue

        print(f"[{index}/{len(raw_files)}] 正在转码：{source.name}", flush=True)
        result = convert_raw_file(source, destination_dir, executable, centroid, overwrite)
        results.append(result)
        print(f"  状态：{result.status}（后端：{result.backend}）", flush=True)

    # 非 Thermo 厂商文件按父目录批次一次性拉起 Wine 容器，全部转完后容器即销毁释放内存。
    timeout_seconds = int(os.getenv("PWIZ_TIMEOUT_SECONDS", str(DEFAULT_PWIZ_TIMEOUT_SECONDS)))
    memory_limit = os.getenv("PWIZ_MEMORY_LIMIT", DEFAULT_PWIZ_MEMORY_LIMIT).strip() or DEFAULT_PWIZ_MEMORY_LIMIT
    for (parent_dir, image), batch_items in container_batches.items():
        for item in batch_items:
            target_mzml = destination_dir / f"{item.stem}.mzML"
            if target_mzml.exists() and overwrite:
                target_mzml.unlink()
        names = [item.name for item in batch_items]
        print(f"[pwiz-wine] 批次拉起容器处理 {len(names)} 个样本（上限内存 {memory_limit}）…", flush=True)
        command = build_pwiz_container_command(
            image, parent_dir, names, destination_dir, centroid, memory_limit=memory_limit
        )
        started_at = time.perf_counter()
        return_code: int | None = None
        batch_error = ""
        try:
            completed = subprocess.run(
                command, capture_output=True, text=True, check=False, timeout=timeout_seconds
            )
            return_code = completed.returncode
            if return_code != 0:
                batch_error = completed.stderr.strip() or completed.stdout.strip() or f"容器退出码 {return_code}"
        except subprocess.TimeoutExpired:
            batch_error = f"Wine 容器批处理超时（超过 {timeout_seconds} 秒）。"
        except OSError as exc:
            batch_error = str(exc)
        elapsed = round(time.perf_counter() - started_at, 3)

        for item in batch_items:
            out_file = destination_dir / f"{item.stem}.mzML"
            ok = return_code == 0 and out_file.is_file() and out_file.stat().st_size > 0
            results.append(
                ConversionResult(
                    str(item),
                    str(out_file),
                    "success" if ok else "failed",
                    elapsed,
                    return_code,
                    "容器批次转码完成。" if ok else (batch_error or "未生成有效的 mzML 文件。"),
                    backend="pwiz_wine_container",
                )
            )

    columns = [field.name for field in ConversionResult.__dataclass_fields__.values()]
    result_table = pd.DataFrame([asdict(result) for result in results], columns=columns)
    result_table.to_csv(destination_dir / "conversion_manifest.csv", index=False, encoding="utf-8-sig")
    return result_table


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=_t("将厂商 RAW 质谱数据批量转换为 mzML。", "Batch-convert vendor raw MS data to mzML."))
    input_group = parser.add_mutually_exclusive_group(required=True)
    input_group.add_argument("--input-dir", type=Path, help=_t("包含厂商原始数据的目录。", "Directory containing vendor raw MS data."))
    input_group.add_argument("--input-file", type=Path, help=_t("单个厂商原始文件或样本目录。", "Single vendor raw file or sample directory."))
    parser.add_argument("--output-dir", type=Path, default=Path("outputs/msconvert"))
    parser.add_argument("--msconvert-path", type=Path, help=_t("msconvert 路径，优先于环境变量。", "Path to msconvert; overrides environment variables."))
    parser.add_argument("--centroid", choices=("vendor", "cwt", "none"), default="vendor")
    parser.add_argument("--overwrite", action="store_true", help=_t("覆盖已有 mzML 输出。", "Overwrite existing mzML outputs."))
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        executable = args.msconvert_path
        raw_files = [resolve_path(args.input_file)] if args.input_file else discover_raw_files(args.input_dir)
        if not raw_files:
            print(_t("未发现受支持的原始质谱数据（.raw/.d/.wiff/.wiff2/.lcd）。", "No supported raw MS data found (.raw/.d/.wiff/.wiff2/.lcd)."))
            return 1

        results = convert_batch(raw_files, args.output_dir, executable, args.centroid, args.overwrite)
    except (FileNotFoundError, NotADirectoryError, ValueError) as exc:
        print(_t(f"错误：{exc}", f"Error: {exc}"))
        return 1

    failed_count = int((results["status"] == "failed").sum())
    print(_t(f"处理完成：共 {len(results)} 个，失败 {failed_count} 个。", f"Completed: {len(results)} total, {failed_count} failed."))
    print(_t(f"转换清单：{resolve_path(args.output_dir) / 'conversion_manifest.csv'}", f"Conversion manifest: {resolve_path(args.output_dir) / 'conversion_manifest.csv'}"))
    return 1 if failed_count else 0


if __name__ == "__main__":
    raise SystemExit(main())
