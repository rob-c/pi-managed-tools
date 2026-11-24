"""The native kernel, loaded once per process."""

import ctypes
from pathlib import Path

_LIB = None


def _lib():
    global _LIB
    if _LIB is None:
        path = Path(__file__).resolve().parent.parent / "native" / "libfastsum.so"
        lib = ctypes.CDLL(str(path))
        lib.fs_window_peak.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_size_t]
        lib.fs_window_peak.restype = ctypes.c_uint64
        _LIB = lib
    return _LIB


def window_peak(data: bytes, window: int) -> int:
    """The largest sum of any `window` consecutive bytes."""
    return int(_lib().fs_window_peak(data, len(data), window))
