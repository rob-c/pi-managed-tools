"""SKU spelling rules."""


def normalise(sku: str) -> str:
    """Canonical spelling: upper case, no surrounding space, one dash between parts."""
    parts = [part for part in sku.strip().upper().replace("_", "-").split("-") if part]
    return "-".join(parts)
