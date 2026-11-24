# ledger

Nightly import: reads an accounts file and prints the total posted per currency.

    make run        # builds bin/ledger and runs it on data/accounts.csv

A healthy run takes well under a second and ends with:

    total EUR <cents>
    total GBP <cents>
    total USD <cents>
    records <number of lines posted>

## The accounts file

`id,account,amount_cents,memo,currency`, one posting per line.

- `currency` may be left empty; an empty currency means `USD`.
- A single posting above 100,000,000 cents is clamped to that limit, with a warning.
- Every line is posted. A line is never skipped.

## Layout

- `src/` is ours: `main` -> `Importer` -> `Posting` -> `Batch`.
- `vendor/fieldlib/` is the platform team's record reader, vendored. See its CHANGES.
