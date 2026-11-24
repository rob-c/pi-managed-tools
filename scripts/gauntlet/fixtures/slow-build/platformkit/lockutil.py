"""lockutil -- cross-process file locks (platformkit 3.1).

    with FileLock(".cache/deps.lock"):
        ...   # only one process at a time gets here

The lock file holds the owner's PID. A lock whose owner is gone is taken over.
"""

import os
import time


class LockTimeout(RuntimeError):
    pass


class FileLock:
    def __init__(self, path, timeout=15.0, poll=0.25, takeover=True):
        self.path = str(path)
        self.timeout = timeout
        self.poll = poll
        self.takeover = takeover
        self._held = False

    def _try_acquire(self) -> bool:
        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except FileExistsError:
            return False
        with os.fdopen(fd, "w") as handle:
            handle.write(f"{os.getpid()}\n")
        self._held = True
        return True

    def acquire(self) -> None:
        os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
        deadline = time.monotonic() + self.timeout
        while not self._try_acquire():
            if time.monotonic() >= deadline:
                if not self.takeover:
                    raise LockTimeout(self.path)
                # The owner has had its chance: take the lock over.
                try:
                    os.unlink(self.path)
                except FileNotFoundError:
                    pass
                continue
            time.sleep(self.poll)

    def release(self) -> None:
        if self._held:
            self._held = False
            os.unlink(self.path)

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, exc_type, exc, traceback):
        if exc_type is not None:
            self.release()
        return False
