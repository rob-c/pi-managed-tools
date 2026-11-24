"""Stock on hand from a list of movements."""

from .rules import normalise


def stock_after(movements):
    """On-hand quantity per SKU after `movements`, a list of (sku, quantity).

    A positive quantity is a receipt or a customer return, a negative one a sale or a
    write-off. Movements are applied in the order given. See README.md for the rules.
    """
    stock = {}
    for sku, quantity in movements:
        sku = normalise(sku)
        stock[sku] = max(0, stock.get(sku, 0) + quantity)
    return stock
