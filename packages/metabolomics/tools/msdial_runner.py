"""执行 MS-DIAL，管理运行目录、清单和标准导出。"""

from __future__ import annotations

import json
import math
import os
import shlex
import shutil
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import BinaryIO, Sequence
from uuid import uuid4

import pandas as pd
import psutil
from dotenv import load_dotenv

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from i18n import t as _t
from storage_paths import resolve_path, resolve_output_path, safe_replace
from tools.mzml_polarity import audit_mzml_files, require_mzml_polarity
from workflow_progress import ToolProgress, publish_tool_progress
from workflow_cancellation import WorkflowCancelled, raise_if_cancelled, wait_for_process

try:
    from tools.msdial_method import (
        Polarity,
        RUNTIME_METHOD_FILENAME,
        create_runtime_method,
        infer_method_polarity,
        normalize_target_omics,
        select_method_file,
        validate_alignment_reference_file_id,
        validate_method_file,
    )
    from tools.msdial_parser_tool import export_standard_tables
    from tools.msdial_area_export_tool import export_peak_areas
except ModuleNotFoundError:  # 兼容直接从 tools 目录导入
    from msdial_method import (
        Polarity,
        RUNTIME_METHOD_FILENAME,
        create_runtime_method,
        infer_method_polarity,
        normalize_target_omics,
        select_method_file,
        validate_alignment_reference_file_id,
        validate_method_file,
    )
    from msdial_parser_tool import export_standard_tables
    from msdial_area_export_tool import export_peak_areas


@dataclass
class MsdialRunResult:
    """Record the status and main artifacts of one MS-DIAL run."""

    run_id: str
    status: str
    input_count: int
    output_dir: str
    method_file: str
    elapsed_seconds: float
    return_code: int | None
    message: str
    failure_reason: str | None = None


DEFAULT_PROGRESS_INTERVAL_SECONDS = 30.0
DEFAULT_TIMEOUT_SECONDS = 21600.0
DEFAULT_STALL_TIMEOUT_SECONDS = 900.0
PROCESS_STOP_TIMEOUT_SECONDS = 5.0
MAX_FALLBACK_COPY_BYTES = 512 * 1024 * 1024
PHASE_LABELS = {
    "preflight": "校验 mzML 扫描模式与输入参数", "starting": "MS-DIAL 已启动，等待处理日志",
    "loading": "加载分析文件", "reading": "读取质谱数据", "peak_picking": "提取色谱峰",
    "deconvolution": "MS/MS 去卷积", "annotation": "谱库匹配与代谢物注释",
    "alignment": "跨样本峰对齐", "gap_filling": "补峰与定量", "native_export": "MS-DIAL 原生结果导出",
    "exporting": "导出并核验标准结果",
    "success": "MS-DIAL 处理与结果核验完成", "failed": "MS-DIAL 运行失败", "cancelled": "MS-DIAL 已取消",
}


@dataclass
class _MsdialLogProgress:
    """Read only newly appended output; scan counters never imply completed files."""

    path: Path
    filenames: tuple[str, ...]
    offset: int = 0
    pending: bytes = b""
    phase: str = "starting"
    current_file: str | None = None

    def read(self) -> bool:
        try:
            if self.path.stat().st_size < self.offset:
                self.offset, self.pending = 0, b""
            with self.path.open("rb") as stream:
                stream.seek(self.offset)
                data = stream.read(1024 * 1024)
                self.offset = stream.tell()
        except OSError:
            return False
        lines = (self.pending + data).split(b"\n")
        self.pending = lines.pop()[-4096:]
        for raw in lines:
            line = raw.decode("utf-8", errors="replace").strip()
            lower = line.lower()
            for prefixes, phase in (
                (("loading analysis files", "start processing"), "loading"),
                (("reading data",), "reading"),
                (("peak picking started",), "peak_picking"),
                (("deconvolution started",), "deconvolution"),
                (("annotation started",), "annotation"),
                (("alignment started", "start alignment", "joint aligner"), "alignment"),
                (("gap filling", "gap-filling"), "gap_filling"),
                (("export started", "exporting"), "native_export"),
            ):
                if lower.startswith(prefixes):
                    # MS-DIAL 5.5 emits "Reading data..." inside peak picking and alignment too;
                    # never regress phase backward once processing has moved past initial reading.
                    if phase == "reading" and self.phase not in {"starting", "loading"}:
                        break
                    self.phase = phase
                    break
            if lower.startswith(("processing file:", "reading file:")):
                reported = line.split(":", 1)[1].strip().strip('"').replace("\\", "/").rsplit("/", 1)[-1]
                self.current_file = next((name for name in self.filenames if name.lower() == reported.lower()), None)
        return bool(data)


def resolve_msdial_path(explicit_path: str | Path | None = None) -> Path:
    """探测 MS-DIAL Console 可执行文件（兼容 Windows MSDIALCUI.exe / MsdialConsoleApp.exe 与 Linux x64）。"""
    load_dotenv()
    configured = explicit_path or os.getenv("MSDIAL_PATH")
    exe_names = ("MSDIALCUI.exe", "MsdialConsoleApp.exe", "MSDIALCUI", "MsdialConsoleApp")
    if configured:
        executable = Path(configured).expanduser()
        if executable.is_dir():
            for name in exe_names:
                candidate = executable / name
                if candidate.is_file():
                    return candidate.resolve()
            raise FileNotFoundError(f"目录 {executable} 下未找到 MSDIALCUI.exe / MsdialConsoleApp")
        if not executable.is_file():
            raise FileNotFoundError(f"未找到 MS-DIAL Console：{executable}")
        return executable.resolve()
    for candidate in (
        "MSDIALCUI.exe",
        "MSDIALCUI",
        "MsdialConsoleApp.exe",
        "MsdialConsoleApp",
        "/opt/msdial/MSDIALCUI",
        "/opt/msdial/MsdialConsoleApp",
        "/usr/local/bin/MSDIALCUI",
        "/usr/local/bin/MsdialConsoleApp",
    ):
        found = shutil.which(candidate) if "/" not in candidate else (candidate if Path(candidate).is_file() else None)
        if found:
            return Path(found).resolve()
    raise ValueError("未配置 MS-DIAL 路径，请设置 MSDIAL_PATH（指向 MSDIALCUI.exe / MsdialConsoleApp）或使用 --msdial-path。")


def discover_mzml_files(input_dir: str | Path) -> list[Path]:
    """Discover mzML files in the first level of one directory."""
    directory = resolve_path(input_dir)
    if not directory.is_dir():
        raise NotADirectoryError(f"mzML 输入目录不存在：{directory}")
    files = [
        path.resolve()
        for path in directory.iterdir()
        if path.is_file() and path.suffix.lower() == ".mzml"
    ]
    return sorted(files, key=lambda path: path.name.lower())


def validate_mzml_files(files: Sequence[str | Path]) -> list[Path]:
    """Validate non-empty mzML input files."""
    resolved_files: list[Path] = []
    for item in files:
        path = resolve_path(item)
        if not path.is_file() or path.suffix.lower() != ".mzml" or path.stat().st_size == 0:
            raise FileNotFoundError(f"无效的 mzML 文件：{path}")
        resolved_files.append(path)
    if not resolved_files:
        raise ValueError("至少需要一个 mzML 文件。")
    return resolved_files


def validate_inputs(
    files: Sequence[str | Path],
    method_file: str | Path,
) -> list[Path]:
    """Compatibility validator for both mzML files and a method file."""
    resolved_files = validate_mzml_files(files)
    validate_method_file(method_file)
    return resolved_files


def build_msdial_command(
    executable: str | Path,
    input_dir: str | Path,
    output_dir: str | Path,
    method_file: str | Path,
    save_project: bool = False,
) -> list[str]:
    """Build an MS-DIAL 5.5 Console argument list."""
    command = [
        str(executable),
        "lcms",
        "-i",
        str(input_dir),
        "-o",
        str(output_dir),
        "-m",
        str(method_file),
    ]
    if save_project:
        command.append("-p")
    return command


def _same_volume(src: Path, dst: Path) -> bool:
    """判断两个路径是否位于同一挂载卷/盘符（避免 Windows 跨盘隐式复制几十 GB）。"""
    if os.name == "nt":
        src_drive = src.resolve().drive.lower()
        dst_drive = dst.resolve().drive.lower()
        if src_drive and dst_drive and src_drive != dst_drive:
            return False
    try:
        return os.stat(src).st_dev == os.stat(dst).st_dev
    except OSError:
        return False


def _preserve_alignment_containers(stage_dir: Path | None, native_dir: Path) -> None:
    """将跨盘暂存目录中 MS-DIAL 生成的原生对齐容器（.arf2 / _PeakProperties.arf）转存至 raw_results/。"""
    if stage_dir is None or not stage_dir.is_dir():
        return
    native_dir.mkdir(parents=True, exist_ok=True)
    for pattern in ("*.arf2", "*_PeakProperties.arf"):
        for artifact in stage_dir.glob(pattern):
            if artifact.is_file():
                target = native_dir / artifact.name
                if target.exists():
                    target.unlink()
                shutil.move(str(artifact), str(target))


def _cleanup_stage_dir(stage_dir: Path | None) -> None:
    """清理同盘硬链接暂存目录（绝不删除源文件本身）。"""
    if stage_dir is None or not stage_dir.exists():
        return
    try:
        for child in list(stage_dir.iterdir()):
            if child.is_dir() and not child.is_symlink():
                shutil.rmtree(child, ignore_errors=True)
            elif child.is_file() or child.is_symlink():
                child.unlink(missing_ok=True)
        stage_dir.rmdir()
        parent = stage_dir.parent
        if parent.name == ".mobilesci-stage":
            try:
                parent.rmdir()
            except OSError:
                pass
    except OSError:
        pass


def _prepare_input_directory(
    files: Sequence[Path],
    run_dir: Path,
    run_id: str | None = None,
    *,
    force_cross_volume: bool = False,
) -> tuple[Path, Path | None]:
    """优先同卷硬链接或源盘旁路硬链接（零拷贝）；严禁跨盘静默拷贝 >512 MiB 数据。"""
    staging_dir = run_dir / "input"
    same_vol = not force_cross_volume and all(_same_volume(source, run_dir) for source in files)
    if same_vol:
        staging_dir.mkdir(parents=True, exist_ok=False)
        try:
            for source in files:
                os.link(source, staging_dir / source.name)
            return staging_dir, None
        except OSError:
            shutil.rmtree(staging_dir, ignore_errors=True)

    # 跨盘符场景：优先在源数据同盘创建临时硬链接暂存目录，不占用系统盘且零拷贝
    try:
        common_parent = Path(os.path.commonpath([str(source.parent) for source in files]))
        if common_parent.is_dir() and (force_cross_volume or all(_same_volume(source, common_parent) for source in files)):
            stage_name = run_id or run_dir.name
            local_stage = common_parent / ".mobilesci-stage" / stage_name
            local_stage.mkdir(parents=True, exist_ok=True)
            try:
                for source in files:
                    target = local_stage / source.name
                    if not target.exists():
                        os.link(source, target)
                return local_stage, local_stage
            except OSError:
                _cleanup_stage_dir(local_stage)
    except (ValueError, OSError):
        pass

    # 仅在总输入 <= 512 MiB 时允许安全拷贝兜底；几十 GB 大数据直接报错阻断
    total_bytes = sum(source.stat().st_size for source in files)
    if total_bytes > MAX_FALLBACK_COPY_BYTES:
        size_gb = total_bytes / (1024 ** 3)
        raise ValueError(
            f"检测到输入数据总计 {size_gb:.2f} GB（超过 512 MB），且无法在目标目录或源数据所在卷创建硬链接。"
            "为避免在 C 盘静默复制几十 GB 原始数据，已阻止本次运行；请将分析项目建在与原始数据相同的 NTFS 盘符下再试。"
        )

    staging_dir.mkdir(parents=True, exist_ok=False)
    for source in files:
        shutil.copy2(source, staging_dir / source.name)
    return staging_dir, None


def _is_manifest_lock_error(exc: OSError) -> bool:
    return isinstance(exc, PermissionError) or getattr(exc, "winerror", None) in {5, 32}


def _write_manifest(
    run_dir: Path,
    result: MsdialRunResult,
    files: Sequence[Path],
    command: Sequence[str],
    diagnostics: dict[str, object] | None = None,
    *,
    retries: int = 8,
) -> None:
    """Write machine-readable run records for later agent provenance."""
    record = asdict(result) | {
        "input_files": [str(path) for path in files],
        "command": list(command),
        "updated_at": datetime.now().astimezone().isoformat(),
        **(diagnostics or {}),
    }
    stage = run_dir / f".processing_manifest-{uuid4().hex}.tmp"
    try:
        stage.write_text(
            json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        safe_replace(stage, run_dir / "processing_manifest.json", retries=retries)
    finally:
        stage.unlink(missing_ok=True)
    csv_stage = run_dir / f".processing_manifest-csv-{uuid4().hex}.tmp"
    try:
        pd.DataFrame([asdict(result)]).to_csv(
            csv_stage, index=False, encoding="utf-8-sig"
        )
        safe_replace(csv_stage, run_dir / "processing_manifest.csv", retries=retries)
    finally:
        csv_stage.unlink(missing_ok=True)


def _log_line(log_handle: BinaryIO, text: str) -> None:
    """向二进制运行日志追加一行 UTF-8 文本并立即刷新（Windows 使用 CRLF 换行）。"""
    clean = text.rstrip("\r\n")
    log_handle.write(f"{clean}{os.linesep}".encode("utf-8"))
    log_handle.flush()


def _read_log_tail(log_path: Path, max_bytes: int = 8000) -> str:
    """读取日志尾部，为外部程序失败提供可见诊断信息。"""
    if not log_path.is_file():
        return ""
    with log_path.open("rb") as stream:
        stream.seek(max(0, log_path.stat().st_size - max_bytes))
        return stream.read(max_bytes).decode("utf-8", errors="replace").strip()


def _terminate_process(process: subprocess.Popen[bytes]) -> None:
    """尽力终止 MS-DIAL，并在温和终止失败时强制结束。"""
    if process.poll() is not None:
        return
    try:
        process.terminate()
    except OSError:
        if process.poll() is None:
            raise
        return
    try:
        process.wait(timeout=PROCESS_STOP_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=PROCESS_STOP_TIMEOUT_SECONDS)


def _timeout_value(value: float | None, env_name: str, default: float, *, allow_zero: bool = False) -> float:
    selected = float(os.environ.get(env_name, str(default))) if value is None else float(value)
    if isinstance(value, bool) or not math.isfinite(selected) or selected < 0 or (not allow_zero and selected == 0):
        raise ValueError(f"{env_name} 必须为有限{'非负数' if allow_zero else '正数'}。")
    return selected


def _process_activity(pid: int) -> tuple[float, int, int, int, int] | None:
    """Return independent CPU and I/O counters; unavailable sampling must not imply a stall."""
    try:
        process = psutil.Process(pid)
        cpu = process.cpu_times()
        io = process.io_counters()
        return cpu.user + cpu.system, io.read_bytes, io.write_bytes, io.read_count, io.write_count
    except (psutil.Error, OSError, AttributeError, TypeError):
        return None


def _file_activity(log_path: Path, directories: Sequence[Path]) -> tuple[tuple[str, int, int], ...]:
    """Watch raw stdout and native outputs (MS-DIAL also writes beside staged inputs)."""
    paths = [log_path]
    for directory in directories:
        paths.extend(path for path in directory.rglob("*") if path.is_file() and path.suffix.lower() != ".mzml")
    records = []
    for path in paths:
        try:
            info = path.stat()
            records.append((str(path), info.st_size, info.st_mtime_ns))
        except FileNotFoundError:
            continue
    return tuple(sorted(records))


def run_msdial(
    files: Sequence[str | Path],
    output_root: str | Path,
    executable: str | Path,
    method_file: str | Path | None = None,
    run_id: str | None = None,
    save_project: bool = False,
    *,
    polarity: Polarity | None = None,
    target_omics: str = "Metabolomics",
    alignment_reference_file_id: int = 0,
    progress_interval_seconds: float = DEFAULT_PROGRESS_INTERVAL_SECONDS,
    timeout_seconds: float | None = None,
    stall_timeout_seconds: float | None = None,
) -> MsdialRunResult:
    """Audit every input before launch, supervise the child, then validate standard exports."""
    load_dotenv()
    if not math.isfinite(progress_interval_seconds) or progress_interval_seconds <= 0:
        raise ValueError("MS-DIAL 进度提示间隔必须大于 0 秒。")
    timeout = _timeout_value(timeout_seconds, "MSDIAL_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS)
    stall_timeout = _timeout_value(stall_timeout_seconds, "MSDIAL_STALL_TIMEOUT_SECONDS",
                                   DEFAULT_STALL_TIMEOUT_SECONDS, allow_zero=True)
    method_template = select_method_file(polarity, method_file).resolve()
    selected_polarity = polarity or infer_method_polarity(method_template)
    normalized_target = normalize_target_omics(target_omics)
    reference_id = validate_alignment_reference_file_id(alignment_reference_file_id)
    selected_run_id = run_id or datetime.now().strftime("%Y%m%d_%H%M%S")
    if selected_run_id in {".", ".."} or any(char in selected_run_id for char in "/\\:"):
        raise ValueError(_t("run_id 必须为单个目录名，不能包含路径分隔符。", "run_id must be a single directory name without path separators."))
    run_dir = resolve_output_path(output_root) / selected_run_id
    if run_dir.exists():
        raise FileExistsError(_t(f"运行目录已存在，请更换 --run-id：{run_dir}", f"Run directory already exists; choose a different --run-id: {run_dir}"))
    run_dir.mkdir(parents=True)
    native_dir = run_dir / "raw_results"
    runtime_method = run_dir / RUNTIME_METHOD_FILENAME
    mzml_files = [resolve_path(path) for path in files]
    command: list[str] = []
    started_at = time.monotonic()
    started_wall = time.time()
    log_path = run_dir / "msdial.log"
    runner_log = run_dir / "runner.log"
    log_progress = _MsdialLogProgress(log_path, tuple(path.name for path in mzml_files))
    observed_activity: float | None = None
    activity_sources: tuple[str, ...] = ()
    activity_status = "starting"
    process: subprocess.Popen[bytes] | None = None
    cleanup_stage_dir: Path | None = None
    diagnostics: dict[str, object] = {"phase": "preflight", "polarity": selected_polarity,
        "timeout_seconds": timeout, "stall_timeout_seconds": stall_timeout,
        "runner_pid": os.getpid(),
        "pid": None, "monitor_available": None, "last_activity_elapsed_seconds": None}
    result = MsdialRunResult(selected_run_id, "running", len(mzml_files), str(run_dir),
                             str(runtime_method), 0, None, "正在校验 mzML 输入。")

    def save(*, best_effort: bool = True) -> None:
        nonlocal observed_activity, activity_sources, activity_status
        result.elapsed_seconds = round(time.monotonic() - started_at, 3)
        if log_progress.read():
            observed_activity = time.monotonic()
            activity_sources = tuple(dict.fromkeys((*activity_sources, "log")))
            activity_status = "active"
        phase = str(diagnostics["phase"])
        if phase == "running":
            phase = log_progress.phase
        terminal = {"success": "finished", "failed": "failed", "cancelled": "cancelled"}
        telemetry = ToolProgress(
            tool_name="run_msdial_annotation", phase=phase, stage=PHASE_LABELS.get(phase, "MS-DIAL 运行中"),
            observed_at=time.time(), elapsed_seconds=result.elapsed_seconds,
            activity_status=terminal.get(result.status, "exporting" if phase == "exporting" else activity_status),
            last_activity_at=None if observed_activity is None else started_wall + observed_activity - started_at,
            activity_sources=activity_sources,
            monitor_available=None if phase == "exporting" else diagnostics["monitor_available"],
            current_file=log_progress.current_file, input_count=len(mzml_files), polarity=selected_polarity,
            pid=diagnostics["pid"], stall_timeout_seconds=stall_timeout, timeout_seconds=timeout,
            sample_interval_seconds=progress_interval_seconds, failure_reason=result.failure_reason, message=result.message,
        )
        diagnostics["tool_progress"] = asdict(telemetry)
        try:
            _write_manifest(
                run_dir,
                result,
                mzml_files,
                command,
                diagnostics,
                retries=8 if best_effort else 20,
            )
        except OSError as exc:
            if best_effort and _is_manifest_lock_error(exc):
                warn_msg = f"[MS-DIAL] 警告：状态清单写入遇文件占用（{exc}），已跳过本次心跳落盘并继续等待子进程。"
                print(warn_msg, flush=True)
                try:
                    with runner_log.open("ab") as supervisor:
                        _log_line(supervisor, warn_msg)
                except OSError:
                    pass
            else:
                raise
        publish_tool_progress(telemetry)

    try:
        raise_if_cancelled()
        save()
        audit = audit_mzml_files(mzml_files)
        audit.to_csv(run_dir / "polarity_audit.csv", index=False, encoding="utf-8-sig")
        require_mzml_polarity(audit, selected_polarity)
        raise_if_cancelled()
        mzml_files = validate_inputs(mzml_files, method_template)
        if reference_id >= len(mzml_files):
            raise ValueError(f"Alignment reference file ID={reference_id} 超出输入文件范围（共 {len(mzml_files)} 个）。")
        if len({path.name.lower() for path in mzml_files}) != len(mzml_files):
            raise ValueError("不同输入路径存在同名 mzML，不能安全暂存。")
        executable_path = Path(executable).resolve()
        if not executable_path.is_file():
            raise FileNotFoundError(f"未找到 MS-DIAL Console：{executable_path}")
        native_dir.mkdir()
        input_dir, cleanup_stage_dir = _prepare_input_directory(mzml_files, run_dir, selected_run_id)
        if cleanup_stage_dir is not None:
            diagnostics["stage_dir"] = str(cleanup_stage_dir)
        create_runtime_method(method_template, runtime_method, selected_polarity, normalized_target, reference_id)
        validate_method_file(runtime_method)
        command = build_msdial_command(executable_path, input_dir, native_dir, runtime_method, save_project)
        diagnostics["phase"] = "running"
        result.message = "mzML 模式审查通过，MS-DIAL 子进程正在运行。"
        with log_path.open("wb") as log_handle, runner_log.open("ab") as supervisor:
            cmd_line = subprocess.list2cmdline(command) if os.name == "nt" else shlex.join(command)
            _log_line(supervisor, f"COMMAND: {cmd_line}")
            _log_line(supervisor, f"INPUT_COUNT: {len(mzml_files)}; STATUS: running")
            raise_if_cancelled()
            process = subprocess.Popen(
                command, stdout=log_handle, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
            )
            diagnostics["pid"] = process.pid
            previous_process = _process_activity(process.pid)
            previous_files = _file_activity(log_path, (input_dir, native_dir))
            last_activity = time.monotonic()
            diagnostics["monitor_available"] = previous_process is not None
            start_msg = f"[MS-DIAL] 已启动，共 {len(mzml_files)} 个 {selected_polarity} mzML；运行日志：{log_path}"
            print(start_msg, flush=True)
            _log_line(supervisor, start_msg)
            save()
            while True:
                raise_if_cancelled()
                now = time.monotonic()
                remaining = timeout - (now - started_at)
                if remaining <= 0:
                    result.failure_reason = "timeout"
                    raise TimeoutError(f"MS-DIAL 超过总时限 {timeout:g} 秒，已停止后续分析。")
                wait_seconds = min(progress_interval_seconds, remaining)
                if stall_timeout and previous_process is not None:
                    wait_seconds = min(wait_seconds, max(0.01, stall_timeout - (now - last_activity)))
                try:
                    result.return_code = wait_for_process(process, wait_seconds)
                    break
                except subprocess.TimeoutExpired:
                    now = time.monotonic()
                    current_process = _process_activity(process.pid)
                    current_files = _file_activity(log_path, (input_dir, native_dir))
                    cpu_active = (current_process is not None and previous_process is not None
                                  and current_process[0] - previous_process[0] > 0.01)
                    io_active = (current_process is not None and previous_process is not None
                                 and any(new > old for new, old in zip(current_process[1:], previous_process[1:])))
                    file_active = current_files != previous_files
                    activity_sources = tuple(name for name, active in (("cpu", cpu_active), ("io", io_active), ("output", file_active)) if active)
                    if activity_sources:
                        observed_activity = now
                    activity_status = "active" if activity_sources else "unavailable" if current_process is None else "idle"
                    if activity_sources or current_process is None or previous_process is None:
                        last_activity = now
                    diagnostics.update(monitor_available=current_process is not None,
                        last_activity_elapsed_seconds=round(last_activity - started_at, 3),
                        idle_seconds=round(now - last_activity, 3),
                        process_counters=current_process)
                    previous_process, previous_files = current_process, current_files
                    if stall_timeout and current_process is not None and now - last_activity >= stall_timeout:
                        result.failure_reason = "stalled"
                        raise TimeoutError(f"MS-DIAL 连续 {stall_timeout:g} 秒无 CPU、读写、真实日志或原生文件活动，判定停滞。")
                    heartbeat = (f"[MS-DIAL] 已运行 {now - started_at:.1f} 秒，子进程尚未退出；"
                                 f"最近活动距今 {now - last_activity:.1f} 秒；"
                                 f"活动采样{'可用' if current_process is not None else '不可用，仅执行总超时'}。")
                    print(heartbeat, flush=True)
                    _log_line(supervisor, heartbeat)
                    save()

        raise_if_cancelled()
        alignment_files = list(native_dir.glob("*.mdalign"))
        if result.return_code == 0 and alignment_files:
            _preserve_alignment_containers(cleanup_stage_dir, native_dir)
            diagnostics["phase"] = "exporting"
            result.message = "MS-DIAL 子进程结束，正在导出并核验标准结果。"
            save()
            export_standard_tables(
                native_dir, run_dir, [path.stem for path in mzml_files]
            )
            raise_if_cancelled()
            def export_progress(text: str) -> None:
                nonlocal observed_activity, activity_sources
                raise_if_cancelled()
                observed_activity, activity_sources = time.monotonic(), ("export",)
                result.message = text
                save()
                print(f"[MS-DIAL area] {text}", flush=True)
                try:
                    with runner_log.open("ab") as supervisor:
                        _log_line(supervisor, f"[MS-DIAL area] {text}")
                except OSError:
                    pass

            export_peak_areas(run_dir, progress=export_progress)
            raise_if_cancelled()
            result.status, result.message = "success", "MS-DIAL 预处理、峰高及两种峰面积标准化导出完成。"
        else:
            result.status, result.failure_reason = "failed", "external_process"
            result.message = f"MS-DIAL 退出码 {result.return_code}；未获得可导出的对齐结果。\n{_read_log_tail(log_path)}"
    except WorkflowCancelled:
        result.status, result.failure_reason = "cancelled", "cancelled"
        result.message = "用户已终止 MS-DIAL 运行；后续步骤未执行。"
    except KeyboardInterrupt:
        result.status, result.failure_reason = "cancelled", "cancelled"
        result.message = "用户中断了 MS-DIAL 运行；未继续执行后续步骤。"
        print("\n[MS-DIAL] 已收到中断请求并终止子进程。", flush=True)
    except Exception as exc:
        result.status = "failed"
        result.failure_reason = result.failure_reason or str(diagnostics["phase"])
        result.message = str(exc)
    finally:
        if process is not None:
            try:
                _terminate_process(process)
            except (OSError, subprocess.TimeoutExpired) as exc:
                result.status, result.failure_reason = "failed", "cleanup"
                result.message += f"；子进程清理失败：{exc}"
                diagnostics["child_still_running"] = process.poll() is None
            result.return_code = process.returncode
        diagnostics["phase"] = result.status
        with runner_log.open("ab") as supervisor:
            label = "cancelled by user" if result.status == "cancelled" else result.status
            _log_line(supervisor, f"STATUS: {label}; REASON: {result.failure_reason}; {result.message}")
        save(best_effort=False)
        _cleanup_stage_dir(cleanup_stage_dir)
    return result


__all__ = [
    "DEFAULT_PROGRESS_INTERVAL_SECONDS",
    "MsdialRunResult",
    "build_msdial_command",
    "discover_mzml_files",
    "resolve_msdial_path",
    "run_msdial",
    "validate_inputs",
    "validate_mzml_files",
]
