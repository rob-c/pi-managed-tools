"""python3 -m pipeline.run DATA_DIR

Prints one line per chunk as its result is collected, then the total.
"""

import multiprocessing
import sys
from pathlib import Path

from . import WINDOW, WORKERS
from .collect import Collector
from .kernel import window_peak


def process(path: str) -> tuple[str, int]:
    data = Path(path).read_bytes()
    return Path(path).stem, window_peak(data, WINDOW)


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: python3 -m pipeline.run DATA_DIR", file=sys.stderr)
        return 2
    chunks = sorted(str(path) for path in Path(argv[1]).glob("chunk-*.bin"))
    journal = Path("journal.txt")
    journal.unlink(missing_ok=True)
    collector = Collector(journal)
    print(f"pipeline: {len(chunks)} chunks, window {WINDOW}, {WORKERS} workers")
    with multiprocessing.Pool(WORKERS) as pool:
        for name, peak in pool.imap(process, chunks):
            collector.add(name, peak)
            print(f"{name} peak={peak}")
    collector.close()
    print(f"chunks={collector.count()}")
    print(f"total={collector.total()}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
