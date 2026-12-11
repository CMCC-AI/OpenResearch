"""显示真实步骤进度，并为未知耗时提供等待提示。"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
import logging
import shutil
import sys
from threading import Event, Lock, Thread
import time
from typing import Callable, Iterator, TextIO
import unicodedata


@dataclass(frozen=True)
class ToolProgress:
    """Observed tool telemetry; timestamps are epoch seconds, never estimated sample progress."""

    tool_name: str
    phase: str
    stage: str
    observed_at: float
    elapsed_seconds: float
    activity_status: str = "starting"
    last_activity_at: float | None = None
    activity_sources: tuple[str, ...] = ()
    monitor_available: bool | None = None
    current_file: str | None = None
    input_count: int | None = None
    polarity: str | None = None
    pid: int | None = None
    stall_timeout_seconds: float | None = None
    timeout_seconds: float | None = None
    sample_interval_seconds: float = 30.0
    failure_reason: str | None = None
    message: str = ""


_tool_listener: ContextVar[Callable[[ToolProgress], None] | None] = ContextVar("tool_progress_listener", default=None)


@contextmanager
def observe_tool_progress(listener: Callable[[ToolProgress], None]) -> Iterator[None]:
    """Scope telemetry to this invocation; no callbacks enter model arguments or checkpoints."""
    token = _tool_listener.set(listener)
    try:
        yield
    finally:
        _tool_listener.reset(token)


def publish_tool_progress(update: ToolProgress) -> None:
    listener = _tool_listener.get()
    if listener is not None:
        try:
            listener(update)
        except Exception:
            # A UI/storage observer must not abort a scientific computation.
            logging.getLogger(__name__).exception("Unable to publish tool progress")


@dataclass(frozen=True)
class ProgressUpdate:
    stage: str
    completed: int | None = None
    total: int | None = None
    tool_progress: ToolProgress | None = None
    reset_tool_progress: bool = True


class ConsoleProgress:
    """后台线程只刷新显示；分析仍在调用线程执行，保留 Ctrl+C 行为。"""

    def __init__(self, stream: TextIO | None = None, *, refresh_seconds: float = 0.2,
                 log_interval_seconds: float = 10.0) -> None:
        self.stream = stream if stream is not None else sys.stderr
        self.refresh_seconds = max(0.05, refresh_seconds)
        self.log_interval_seconds = max(self.refresh_seconds, log_interval_seconds)
        self._lock = Lock()
        self._stop = Event()
        self._thread: Thread | None = None
        self._update = ProgressUpdate("准备处理")
        self._started = 0.0
        self._last_log = 0.0
        self._width = 0

    def update(self, update: ProgressUpdate) -> None:
        with self._lock:
            self._update = update
            if self._thread is not None:
                self._render(force=True)

    def _render(self, *, force: bool = False, finished: bool = False) -> None:
        now = time.monotonic()
        tty = self.stream.isatty()
        if not tty and not force and now - self._last_log < self.log_interval_seconds:
            return
        elapsed = max(0, int(now - self._started))
        update = self._update
        total = update.total
        if total is not None and total > 0 and update.completed is not None:
            completed = min(total, max(0, update.completed))
            filled = int(12 * completed / total)
            bar = "#" * filled + "-" * (12 - filled)
            count = f"步骤 {completed}/{total} {int(100 * completed / total)}%"
        else:
            position = int((now - self._started) / self.refresh_seconds) % 12
            bar = "-" * position + ">" + "-" * (11 - position)
            count = "进度待定"
        stage = " ".join(update.stage.split())
        # 将耗时和计数放在前面，窄窗口截断阶段名时仍可见。
        line = f"[进度] [{bar}] {count} 已用 {elapsed // 60:02d}:{elapsed % 60:02d} | {stage}"
        if tty:
            limit = max(1, shutil.get_terminal_size((100, 24)).columns - 1)
            visible, width = [], 0
            for char in line:
                cells = 2 if unicodedata.east_asian_width(char) in {"W", "F"} else 1
                if width + cells > limit:
                    break
                visible.append(char)
                width += cells
            self.stream.write("\r" + "".join(visible) + " " * max(0, self._width - width))
            self._width = width
            if finished:
                self.stream.write("\n")
        else:
            self.stream.write(line + "\n")
        self.stream.flush()
        self._last_log = now

    def _refresh(self) -> None:
        while not self._stop.wait(self.refresh_seconds):
            with self._lock:
                self._render()

    @contextmanager
    def track(self, stage: str) -> Iterator[ConsoleProgress]:
        """每次请求独立计时；成功、异常和中断都会停止并回收刷新线程。"""
        with self._lock:
            if self._thread is not None:
                raise RuntimeError("进度显示已在运行。")
            self._update = ProgressUpdate(stage)
            self._started = time.monotonic()
            self._width = 0
            self._stop.clear()
            self._render(force=True)
            self._thread = Thread(target=self._refresh, name="workflow-progress", daemon=True)
            self._thread.start()
        try:
            yield self
        except BaseException as exc:
            with self._lock:
                previous = self._update
                reason = "已中断" if isinstance(exc, KeyboardInterrupt) else "处理失败"
                self._update = ProgressUpdate(f"{reason}：{previous.stage}", previous.completed, previous.total)
            raise
        finally:
            self._stop.set()
            self._thread.join()
            with self._lock:
                self._render(force=True, finished=True)
                self._thread = None
