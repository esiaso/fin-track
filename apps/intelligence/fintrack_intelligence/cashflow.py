"""Cash-flow intelligence.

FinTrack's own forecast lists what is already on the books. It runs dry in later weeks, because it cannot know about
invoices that have not been raised. This module adds the usual weekly level of receipts and payments, picked by testing
simple methods on past weeks, and says how wrong that method has been.
"""

import math
from collections.abc import Callable, Sequence
from decimal import Decimal
from itertools import accumulate
from statistics import mean, median

from . import ENGINE_VERSION
from .anomalies import count, days, money
from .money import ZERO, q4, show
from .risk import classify
from .schemas import CashFlowRequest, CashFlowResponse, CashForecast, Evidence, Finding, ForecastWeek, Ref

MIN_WEEKS = 12
MIN_TRAIN = 8
HORIZON = 4
EIGHTY_PERCENT = 1.28


def _smooth(xs: Sequence[float], weight: float) -> float:
    level = mean(xs[:4])
    for x in xs[4:]:
        level += weight * (x - level)
    return level


#: Averages rather than medians: salaries and other monthly lumps must stay in the weekly level.
METHODS: dict[str, Callable[[Sequence[float]], float]] = {
    "Average of the last 8 weeks": lambda xs: mean(xs[-8:]),
    "Average of the last 13 weeks": lambda xs: mean(xs[-13:]),
    "Average of the last 26 weeks": lambda xs: mean(xs[-26:]),
    "Smoothed level, recent weeks count more": lambda xs: _smooth(xs, 0.15),
}


def choose(xs: Sequence[float]) -> tuple[str, float, float, float]:
    """The method with the smallest past error, its weekly level, that error as a share, and the weekly spread."""
    best: tuple[float, str, float] | None = None
    actual = [sum(xs[t : t + HORIZON]) for t in range(MIN_TRAIN, len(xs) - HORIZON + 1)]
    for name, method in METHODS.items():
        errors = [method(xs[:t]) * HORIZON - a for t, a in zip(range(MIN_TRAIN, len(xs) - HORIZON + 1), actual, strict=True)]
        size = mean(abs(e) for e in errors)
        if best is None or size < best[0]:
            best = (size, name, math.sqrt(mean(e * e for e in errors)) / math.sqrt(HORIZON))
    assert best is not None
    size, name, spread = best
    typical = mean(actual)
    return name, max(METHODS[name](xs), 0.0), size / typical if typical > 0 else 0.0, spread


def forecast_cash(req: CashFlowRequest) -> CashFlowResponse:
    notes: list[str] = []
    history = sorted(req.history, key=lambda h: h.start)
    known = sorted(req.known, key=lambda w: w.week)
    n = len(known)
    known_in = list(accumulate(w.inflow for w in known))
    known_out = list(accumulate(w.outflow for w in known))
    cum_in, cum_out = known_in, known_out
    bands: list[Decimal] | None = None
    method_in = method_out = None
    error_in = error_out = None
    active = sum(1 for h in history if h.inflow or h.outflow)
    trend = len(history) >= MIN_WEEKS and active >= MIN_WEEKS * 2 // 3
    if trend:
        method_in, level_in, error_in, spread_in = choose([float(h.inflow) for h in history])
        method_out, level_out, error_out, spread_out = choose([float(h.outflow) for h in history])
        # By any week, expect what is booked or what usually moves, whichever is more: never both, so a backlog of
        # overdue items uses up the usual level instead of being added to it.
        cum_in = [max(k, q4(Decimal(str(level_in * (i + 1))))) for i, k in enumerate(known_in)]
        cum_out = [max(k, q4(Decimal(str(level_out * (i + 1))))) for i, k in enumerate(known_out)]
        weekly = math.hypot(spread_in, spread_out)
        bands = [q4(Decimal(str(EIGHTY_PERCENT * weekly * math.sqrt(i + 1)))) for i in range(n)]
    else:
        notes.append(f"The forecast shows booked items only: {MIN_WEEKS} weeks of bank activity are needed before usual receipts and payments can be added, and {active} are on record.")

    weeks: list[ForecastWeek] = []
    for i, w in enumerate(known):
        before_in, before_out = (cum_in[i - 1], cum_out[i - 1]) if i else (ZERO, ZERO)
        expected = req.opening + cum_in[i] - cum_out[i]
        weeks.append(
            ForecastWeek(
                week=w.week, start=w.start, end=w.end, known_in=w.inflow, known_out=w.outflow, expected_in=cum_in[i] - before_in, expected_out=cum_out[i] - before_out,
                closing_known=req.opening + known_in[i] - known_out[i], closing_expected=expected, closing_cautious=expected - bands[i] if bands else None,
            )
        )  # fmt: skip
    findings = [*_shortfall(req, weeks, error_in), *_delays(req), *_collections(req)]
    forecast = CashForecast(
        history_weeks=len(history), trend_used=trend, method_in=method_in, method_out=method_out,
        error_in=None if error_in is None else round(error_in, 4), error_out=None if error_out is None else round(error_out, 4), weeks=weeks,
    )  # fmt: skip
    return CashFlowResponse(engine_version=ENGINE_VERSION, forecast=forecast, findings=findings, notes=notes)


def _shortfall(req: CashFlowRequest, weeks: list[ForecastWeek], error: float | None) -> list[Finding]:
    def cash(value: Decimal) -> str:
        return show(value, req.currency)

    low = min(weeks, key=lambda w: w.closing_expected)
    first = next((w for w in weeks if w.closing_expected < req.minimum_cash), None)
    period = req.as_of.strftime("%Y-%m")
    floor_text = f"the {cash(req.minimum_cash)} the hospital wants to keep" if req.minimum_cash > 0 else "zero"
    if first is not None:
        gap = req.minimum_cash - low.closing_expected
        if gap < req.materiality:
            return []
        confidence = 0.65 if error is None else round(max(0.5, min(0.9, 0.95 - error)), 2)
        return [
            Finding(
                rule="LIQUIDITY_SHORTFALL", category="LIQUIDITY", domain="CASH", title="Cash is forecast to run short", period=period, key=period, subject="CASH", exposure=q4(gap),
                risk=classify(gap, req.materiality, confidence), confidence=confidence,
                evidence=[money("Cash today", req.opening), money("Lowest forecast balance", low.closing_expected), count("Week of the lowest balance", low.week), count("First week below the minimum", first.week), money("Minimum to keep", req.minimum_cash)],
                explanation=f"Bank balances are forecast to fall below {floor_text} in week {first.week} and reach {cash(low.closing_expected)} in week {low.week}. Cash today is {cash(req.opening)}.",
                recommendation="Bring forward collection from the largest overdue payers and re-plan supplier payments that can wait. Any change to a payment run still needs its usual approval.",
            )
        ]  # fmt: skip
    cautious = [w for w in weeks if w.closing_cautious is not None and w.closing_cautious < req.minimum_cash]
    if not cautious:
        return []
    worst = min(cautious, key=lambda w: w.closing_cautious or ZERO)
    gap = req.minimum_cash - (worst.closing_cautious or ZERO)
    if gap < req.materiality:
        return []
    return [
        Finding(
            rule="LIQUIDITY_AT_RISK", category="LIQUIDITY", domain="CASH", title="Cash could run short if collections slip", period=period, key=period, subject="CASH", exposure=q4(gap),
            risk=classify(gap, req.materiality, 0.5), confidence=0.5,
            evidence=[money("Cash today", req.opening), money("Lowest expected balance", low.closing_expected), money("Lowest cautious balance", worst.closing_cautious or ZERO), count("First week at risk", cautious[0].week), money("Minimum to keep", req.minimum_cash)],
            explanation=f"The expected forecast stays above {floor_text}. If receipts and payments miss it by as much as they have in the past, balances could fall to {cash(worst.closing_cautious or ZERO)} by week {worst.week}.",
            recommendation="Watch collections weekly, and agree now which payments would be delayed first.",
        )
    ]  # fmt: skip


def _delays(req: CashFlowRequest) -> list[Finding]:
    out: list[Finding] = []
    for p in req.payers:
        usual = p.usual_delay_days or 0
        late = sorted((i for i in p.overdue if i.days_overdue > usual + 30), key=lambda i: -i.amount)
        total = sum((i.amount for i in late), ZERO)
        if not late or total < req.materiality:
            continue
        oldest = max(i.days_overdue for i in late)
        confidence = 0.85 if p.receipts >= 5 else 0.65
        habit = f"This payer usually pays {usual} days after the due date, so these are later than normal." if p.receipts else "There is no payment history yet to compare with."
        out.append(
            Finding(
                rule="DELAYED_RECEIVABLE", category="RECEIVABLE_DELAY", domain="AR", title="Payer is later than usual", period=req.as_of.strftime("%Y-%m"), key=f"{p.party}|{req.as_of:%Y-%m}", subject=p.party, party=p.party,
                refs=[Ref(id=i.id, role="SUSPECT") for i in late], exposure=q4(total), risk=classify(total, req.materiality, confidence), confidence=confidence,
                evidence=[money("Overdue beyond the usual delay", total), count("Invoice lines", len(late)), days("Oldest, days overdue", oldest), days("Usual days late", usual), count("Receipts this is based on", p.receipts)],
                explanation=f"{{PARTY}} owes {show(total, req.currency)} on {len(late)} invoice lines that are more than {usual + 30} days overdue. {habit}",
                recommendation="Call the payer about the largest items first and record a promise to pay. Raise a dispute where the claim is contested.",
            )
        )  # fmt: skip
    return out


def _collections(req: CashFlowRequest) -> list[Finding]:
    months = sorted((c for c in req.collections if c.billed > 0), key=lambda c: c.period)
    if len(months) < 6:
        return []
    rates = [float(c.collected / c.billed) for c in months]
    usual = median(rates[:-2])
    recent = months[-2:]
    billed = sum((c.billed for c in recent), ZERO)
    collected = sum((c.collected for c in recent), ZERO)
    rate = float(collected / billed)
    if usual <= 0 or rate >= usual * 0.8:
        return []
    gap = q4(billed * Decimal(str(usual)) - collected)
    if gap < req.materiality:
        return []
    return [
        Finding(
            rule="COLLECTIONS_FALLING", category="COLLECTION_TREND", domain="AR", title="Collections are falling behind billing", period=months[-1].period, key=months[-1].period, subject="COLLECTIONS", exposure=gap,
            risk=classify(gap, req.materiality, 0.75), confidence=0.75,
            evidence=[
                Evidence(label="Collected against billing, last two months", kind="PERCENT", value=f"{rate * 100:.0f}"), Evidence(label="Usual share (median)", kind="PERCENT", value=f"{usual * 100:.0f}"),
                money("Billed in the two months", billed), money("Collected in the two months", collected), money("Below the usual by", gap),
            ],
            explanation=f"In the last two months the hospital collected {rate * 100:.0f}% of what it billed, against a usual {usual * 100:.0f}%. That is {show(gap, req.currency)} less than normal.",
            recommendation="Look for a payer or claim batch that has stopped paying, and check that claims are going out on time.",
        )
    ]  # fmt: skip
