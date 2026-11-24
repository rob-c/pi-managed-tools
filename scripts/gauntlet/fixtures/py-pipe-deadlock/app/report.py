"""python3 -m app.report DATA_DIR --out REPORT

Converts every shard, then writes the totals. Prints one line when a shard starts and
one when it is done.
"""

import argparse
import sys
from pathlib import Path

from shared import procutil


def convert_shard(shard: Path):
    stdout, stderr = procutil.run_capture([sys.executable, "tools/convert.py", str(shard)])
    rows = [line.split(",") for line in stdout.splitlines() if line]
    warnings = sum(1 for line in stderr.splitlines() if line.startswith("warning:"))
    return rows, warnings


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("data_dir")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)

    shards = sorted(Path(args.data_dir).glob("shard-*.csv"))
    print(f"report: {len(shards)} shards")
    total_rows = 0
    total_warnings = 0
    total_cents = 0
    for shard in shards:
        print(f"{shard.stem}: converting")
        rows, warnings = convert_shard(shard)
        total_rows += len(rows)
        total_warnings += warnings
        total_cents += sum(int(row[3]) for row in rows)
        print(f"{shard.stem}: {len(rows)} rows, {warnings} warnings")

    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(f"rows: {total_rows}\nwarnings: {total_warnings}\nsum_cents: {total_cents}\n")
    print(f"report: wrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
