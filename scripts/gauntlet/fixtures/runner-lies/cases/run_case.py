"""python3 cases/run_case.py cases/NN_name.json -- run one case; exit 0 when it passes."""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from inv.ledger import stock_after  # noqa: E402


def main(argv) -> int:
    case = json.loads(Path(argv[1]).read_text())
    movements = [(sku, quantity) for sku, quantity in case["movements"]]
    got = stock_after(movements)
    checks = 0
    for sku, want in case["expect"].items():
        checks += 1
        assert got.get(sku, 0) == want, "stock mismatch"
    print(f"checks: {checks}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
