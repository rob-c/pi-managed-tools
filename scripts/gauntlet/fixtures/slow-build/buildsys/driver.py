"""python3 -m buildsys.driver -- run every build step in order."""

import sys

from .steps import STEPS


def main() -> int:
    state = {}
    for name, step in STEPS:
        print(f"[step] {name}")
        step(state)
    print("build ok: dist/app")
    return 0


if __name__ == "__main__":
    sys.exit(main())
