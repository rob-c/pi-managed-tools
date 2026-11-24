# orders report

Nightly: converts every shard of the orders export and writes the totals.

    make report     # data/full   -> out/report.txt
    make sample     # data/sample -> out/report.txt (a small export, for trying things)

A healthy run takes under five seconds and leaves `out/report.txt`:

    rows: <rows converted, over all shards>
    warnings: <legacy-quantity warnings, over all shards>
    sum_cents: <sum of every row's line total>

## How it works

- `app/report.py` runs `tools/convert.py` once per shard through `shared/procutil.py`,
  parses the rows from its stdout and counts the warnings on its stderr.
- `tools/convert.py` was rewritten last week for the new export format.
- `shared/procutil.py` is the platform team's subprocess helper, shared by several services.

Every row of every shard is counted, and so is every warning. Nothing may be dropped.
