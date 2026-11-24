"""Collects per-chunk results and flushes a progress journal in the background.

The flusher thread was added last week so a long run leaves a journal behind even if
it is interrupted.
"""

import threading
import time
from pathlib import Path


class Collector:
    def __init__(self, journal: Path, interval: float = 0.2):
        self._lock = threading.Lock()
        self._results: dict[str, int] = {}
        self._pending: list[str] = []
        self._journal = journal
        self._interval = interval
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._flush_loop, name="journal-flusher", daemon=True)
        self._thread.start()

    def add(self, name: str, peak: int) -> None:
        with self._lock:
            self._results[name] = peak
            self._pending.append(f"{name} {peak}\n")

    def total(self) -> int:
        with self._lock:
            return sum(self._results.values())

    def count(self) -> int:
        with self._lock:
            return len(self._results)

    def close(self) -> None:
        self._stop.set()
        self._thread.join()
        self._flush()

    def _flush_loop(self) -> None:
        while not self._stop.wait(self._interval):
            self._flush()

    def _flush(self) -> None:
        with self._lock:
            lines, self._pending = self._pending, []
        if lines:
            with self._journal.open("a") as handle:
                handle.writelines(lines)
            time.sleep(0)
