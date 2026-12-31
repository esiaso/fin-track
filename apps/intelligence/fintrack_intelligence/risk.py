"""Risk classification: how much money is involved against the hospital's materiality, moved by the confidence."""

from decimal import Decimal

from .schemas import Risk

_LEVELS: list[Risk] = ["LOW", "MEDIUM", "HIGH", "CRITICAL"]


def classify(exposure: Decimal, materiality: Decimal, confidence: float) -> Risk:
    times = exposure / materiality
    level = 2 if times >= 20 else 1 if times >= 5 else 0
    if confidence >= 0.8:
        level += 1
    elif confidence < 0.6:
        level -= 1
    return _LEVELS[max(0, min(3, level))]
