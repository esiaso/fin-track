"""Budget intelligence: where each vote head is likely to end the budget period, from its own monthly spending."""

import math
from decimal import Decimal
from statistics import mean, stdev

from . import ENGINE_VERSION
from .anomalies import count, money
from .money import ZERO, q4, show
from .risk import classify
from .schemas import BudgetForecastRow, BudgetMethod, BudgetRequest, BudgetResponse, BudgetStatus, Evidence, Finding, VoteHead

#: Width of an interval that holds about eight outcomes in ten.
EIGHTY_PERCENT = 1.28


def _project(req: BudgetRequest, v: VoteHead) -> tuple[Decimal, Decimal, Decimal, BudgetMethod, int, float]:
    """Forecast spending for the whole period, its range, the method, months used and confidence."""
    floor = v.actual + v.committed
    total_days = (req.end - req.start).days + 1
    elapsed = min(max((min(req.as_of, req.end) - req.start).days + 1, 0), total_days)
    if req.as_of >= req.end:
        return floor, floor, floor, "NONE", len(v.months), 0.95
    months = [float(p.amount) for p in sorted(v.months, key=lambda p: p.period)]
    if len(months) >= 2:
        closed = sum((p.amount for p in v.months), ZERO)
        year, month = map(int, max(p.period for p in v.months).split("-"))  # quiet months before the first spending are not in the list
        remaining = max((req.end.year - year) * 12 + req.end.month - month, 0)
        average = mean(months)
        method: BudgetMethod
        if len(months) >= 6:
            level, method = (mean(months[-3:]) + average) / 2, "RECENT_WEIGHTED"
        else:
            level, method = average, "MONTHLY_AVERAGE"
        spread = stdev(months)
        forecast = max(closed + q4(Decimal(str(max(level, 0) * remaining))), floor)
        band = q4(Decimal(str(EIGHTY_PERCENT * spread * math.sqrt(remaining * (1 + remaining / len(months))))))
        variation = spread / average if average > 0 else 1.0
        confidence = 0.5 + min(0.25, len(months) * 0.035) + max(0.0, 0.2 - variation * 0.2)
        return forecast, max(forecast - band, floor), forecast + band, method, len(months), round(min(confidence, 0.92), 2)
    if elapsed < 45:
        return floor, floor, floor, "NONE", len(months), 0.3
    forecast = max(q4(v.actual * total_days / elapsed), floor)
    margin = q4((forecast - floor) / 2)
    return forecast, max(forecast - margin, floor), forecast + margin, "ELAPSED_TIME", len(months), 0.45


def _status(req: BudgetRequest, v: VoteHead, forecast: Decimal, method: str) -> BudgetStatus:
    if v.appropriation <= 0:
        return "NO_BUDGET"
    if v.available < 0:
        return "OVER"
    ended = req.as_of >= req.end
    if method == "NONE" and not ended:
        return "TOO_EARLY"
    if forecast > v.appropriation * Decimal("1.05"):
        return "LIKELY_OVER"
    past_half = (req.as_of - req.start).days * 2 >= (req.end - req.start).days
    if past_half and forecast < v.appropriation * Decimal("0.7"):
        return "UNDERUSED"
    return "ON_TRACK"


def forecast_budget(req: BudgetRequest) -> BudgetResponse:
    rows: list[BudgetForecastRow] = []
    findings: list[Finding] = []
    early = 0
    period = min(req.as_of, req.end).strftime("%Y-%m")

    def cash(value: Decimal) -> str:
        return show(value, req.currency)

    def add(v: VoteHead, rule: str, title: str, exposure: Decimal, confidence: float, evidence: list[Evidence], explanation: str, recommendation: str) -> None:
        if exposure < req.materiality:
            return
        risk = classify(exposure, req.materiality, confidence)
        if rule == "BUDGET_UNDERUSED" and risk in ("HIGH", "CRITICAL"):
            risk = "MEDIUM"  # unspent money is worth a question, not an alarm
        findings.append(
            Finding(
                rule=rule, category="BUDGET_COMPLIANCE", domain="BUDGET", title=title, period=period, key=f"{v.id}|{period}", subject=v.id,
                facility=v.facility, department=v.department, exposure=q4(exposure), risk=risk, confidence=confidence,
                evidence=evidence, explanation=explanation, recommendation=recommendation,
            )
        )  # fmt: skip

    for v in req.vote_heads:
        forecast, low, high, method, used, confidence = _project(req, v)
        status = _status(req, v, forecast, method)
        early += status == "TOO_EARLY"
        rows.append(
            BudgetForecastRow(
                id=v.id, appropriation=v.appropriation, actual=v.actual, forecast=forecast, low=low, high=high,
                method=method, months_used=used, status=status, confidence=confidence,
            )
        )  # fmt: skip
        base = [money("Budget", v.appropriation), money("Spent to date", v.actual), money("Ordered or received, not yet in the ledger", v.committed)]
        if status == "OVER":
            over = -v.available
            requested = max(v.appropriation - v.available - v.actual - v.committed, ZERO)
            add(
                v, "BUDGET_OVERRUN", "Vote head is over its budget", over, 0.95, [*base, money("Requested, not yet ordered", requested), money("Over budget by", over)],
                f"{{PLACE}} has used {cash(over)} more than its budget of {cash(v.appropriation)}, counting {cash(v.actual)} already spent and what is ordered or requested.",
                "Stop new orders on this vote head, or raise a budget revision or a virement for approval.",
            )  # fmt: skip
        elif status == "LIKELY_OVER":
            over = forecast - v.appropriation
            add(
                v, "BUDGET_FORECAST_OVERRUN", "Vote head is heading over its budget", over, confidence,
                [*base, money("Forecast at the end of the period", forecast), money("Forecast overrun", over), money("Lower end of the range", low), money("Upper end of the range", high), count("Months of spending used", used)],
                f"At its present rate {{PLACE}} will spend about {cash(forecast)} by the end of the budget period, {cash(over)} over its budget of {cash(v.appropriation)}. The likely range is {cash(low)} to {cash(high)}.",
                "Review the planned spending with the head of the department while there is still time to slow it down or move budget.",
            )  # fmt: skip
        elif status == "UNDERUSED":
            spare = v.appropriation - forecast
            add(
                v, "BUDGET_UNDERUSED", "Vote head is unlikely to use its budget", spare, confidence,
                [*base, money("Forecast at the end of the period", forecast), money("Likely to be left over", spare), count("Months of spending used", used)],
                f"{{PLACE}} is likely to spend about {cash(forecast)} of its {cash(v.appropriation)} budget, leaving {cash(spare)} unused.",
                "Ask the department whether planned work is late or no longer needed. Unneeded budget can be offered for a virement.",
            )  # fmt: skip
    notes = [f"{early} vote heads have too little spending so far to forecast."] if early else []
    return BudgetResponse(engine_version=ENGINE_VERSION, rows=rows, findings=findings, notes=notes)
