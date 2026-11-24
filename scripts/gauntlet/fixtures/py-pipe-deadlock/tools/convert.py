#!/usr/bin/env python3
"""convert.py SHARD.csv -- normalise one shard of the orders export.

Rewritten last week for the new export format. Reads `order,sku,quantity,price_cents`
and writes `order,sku,quantity,line_cents` to stdout. A legacy quantity such as `12pcs`
is accepted, with one warning per row on stderr.
"""

import re
import sys

LEGACY = re.compile(r"^(\d+)\s*(pcs|pc|ea|units?)$", re.IGNORECASE)


def parse_quantity(text, where):
    text = text.strip()
    if text.isdigit():
        return int(text)
    match = LEGACY.match(text)
    if match is None:
        raise ValueError(f"{where}: unreadable quantity {text!r}")
    print(f"warning: {where}: legacy quantity {text!r} read as {match.group(1)}; strip the unit in the export", file=sys.stderr)
    return int(match.group(1))


def main(argv):
    if len(argv) != 2:
        print("usage: convert.py SHARD.csv", file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding="utf-8") as handle:
        header = handle.readline().strip().split(",")
        if header != ["order", "sku", "quantity", "price_cents"]:
            print(f"convert: {path}: unexpected header {header}", file=sys.stderr)
            return 1
        number = 1
        pending = None
        for line in handle:
            number += 1
            line = line.strip()
            if not line:
                continue
            # A row can continue on the next line when the export wrapped it.
            if pending is not None:
                line = pending + line
                pending = None
            parts = line.split(",")
            while len(parts) < 4 and line.endswith("\\"):
                pending = line[:-1]
                break
            if pending is not None:
                continue
            order, sku, quantity, price = parts
            count = parse_quantity(quantity, f"{path}:{number}")
            print(f"{order},{sku},{count},{count * int(price)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
