"""Small, explainable statistics: medians and median deviations, which a few odd values cannot distort."""

import math
from collections.abc import Sequence
from statistics import median

#: A spread below this (about 10%) is treated as 10%, so near-constant amounts do not flag trivial differences.
MIN_LOG_SPREAD = 0.10
OUTLIER_SCORE = 3.5


def outlier_score(value: float, history: Sequence[float]) -> float:
    """Distance of a value from its history's median in robust standard deviations, on a log scale."""
    logs = [math.log(max(h, 0.01)) for h in history]
    mid = median(logs)
    spread = max(1.4826 * median(abs(x - mid) for x in logs), MIN_LOG_SPREAD)
    return (math.log(max(value, 0.01)) - mid) / spread


def outlier_confidence(score: float, history: int) -> float:
    """Rises with how far out the value is and how much history it is compared with. A guide, not a probability."""
    return round(min(0.95, 0.55 + min(0.2, (abs(score) - OUTLIER_SCORE) * 0.04) + min(0.2, history / 100)), 2)


def nearly_same_number(a: str, b: str) -> bool:
    """Equal, or one typing slip apart: a character changed, added or missing, or two neighbours swapped."""
    if a == b:
        return True
    if len(a) > len(b):
        a, b = b, a
    if len(b) - len(a) > 1 or len(b) < 4:
        return False
    i = 0
    while i < len(a) and a[i] == b[i]:
        i += 1
    if len(a) != len(b):
        return a[i:] == b[i + 1 :]
    return a[i + 1 :] == b[i + 1 :] or (a[i : i + 2] == b[i : i + 2][::-1] and a[i + 2 :] == b[i + 2 :])


def sequential(a: str, b: str) -> bool:
    """Consecutive document numbers (1041, 1042) differ by one character but are not typing slips."""
    ta, tb = _tail(a), _tail(b)
    return ta is not None and tb is not None and a[: -len(ta)] == b[: -len(tb)] and 0 < abs(int(ta) - int(tb)) <= 20


def _tail(s: str) -> str | None:
    digits = s[len(s.rstrip("0123456789")) :]
    return digits or None
