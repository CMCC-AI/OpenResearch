"""管理请求级协作取消，信号不进入模型或检查点。"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
import subprocess
from threading import Event
import time
from typing import Iterator


CANCELLED_MESSAGE = "运行已由用户终止；后续步骤未执行。"
_cancel_event: ContextVar[Event | None] = ContextVar("workflow_cancel_event", default=None)


class WorkflowCancelled(Exception):
    """The caller requested cancellation of this task."""


@contextmanager
def cancellation_scope(event: Event) -> Iterator[None]:
    token = _cancel_event.set(event)
    try:
        yield
    finally:
        _cancel_event.reset(token)


def cancellation_requested() -> bool:
    event = _cancel_event.get()
    return event is not None and event.is_set()


def raise_if_cancelled() -> None:
    if cancellation_requested():
        raise WorkflowCancelled(CANCELLED_MESSAGE)


def wait_for_process(process: subprocess.Popen[bytes], timeout: float) -> int:
    """Poll cancellation promptly without increasing the telemetry sampling frequency."""
    if _cancel_event.get() is None:
        return process.wait(timeout=timeout)
    deadline = time.monotonic() + timeout
    while True:
        raise_if_cancelled()
        remaining = deadline - time.monotonic()
        try:
            return process.wait(timeout=max(0, min(0.2, remaining)))
        except subprocess.TimeoutExpired:
            raise_if_cancelled()
            if time.monotonic() >= deadline:
                raise
