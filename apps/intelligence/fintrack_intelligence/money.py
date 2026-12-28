"""Decimal helpers. Amounts never pass through binary floating point; only ratios and scores do."""

from decimal import ROUND_HALF_UP, Decimal

ZERO = Decimal(0)
_Q4 = Decimal("0.0001")


def q4(value: Decimal) -> Decimal:
    return value.quantize(_Q4, rounding=ROUND_HALF_UP)


def plain(value: Decimal) -> str:
    return format(q4(value), "f")


def show(value: Decimal, currency: str) -> str:
    return f"{currency} {value.quantize(Decimal('0.01'), rounding=ROUND_HALF_UP):,.2f}"
