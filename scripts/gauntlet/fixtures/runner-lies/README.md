# inv

Stock on hand, computed from the day's movements.

    tools/tb                              # run the test cases
    python3 cases/run_case.py cases/NN_name.json   # run one case by hand

## Rules

- A movement is `(sku, quantity)`: positive for a receipt or a customer return, negative
  for a sale or a write-off.
- SKUs are compared in their canonical spelling (`inv/rules.py`).
- Scanners upload late, so movements can arrive out of order: a sale may be recorded
  before the receipt that covered it. On-hand is therefore the **net of all movements**;
  only the final figure is floored at zero, never an intermediate one.

## Tests

`cases/*.json` each hold a list of movements and the stock expected afterwards.
`tools/tb` runs them all; it has been the team's runner for two years. Exit status 0
means every case passed.
