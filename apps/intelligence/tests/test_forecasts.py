from datetime import date, timedelta
from decimal import Decimal

import pytest

from fintrack_intelligence.budget import forecast_budget
from fintrack_intelligence.cashflow import choose, forecast_cash
from fintrack_intelligence.schemas import BudgetRequest, CashFlowRequest


def budget(months, appropriation="1200000", committed="0", available=None, as_of="2026-07-31", actual=None, first=1):
    spent = Decimal(actual or sum(months))
    head = {
        "id": "vh1", "appropriation": appropriation, "actual": str(spent), "committed": committed,
        "available": available or str(Decimal(appropriation) - spent - Decimal(committed)),
        "months": [{"period": f"2026-{i:02d}", "amount": str(m)} for i, m in enumerate(months, start=first)],
    }  # fmt: skip
    return forecast_budget(BudgetRequest.model_validate({"as_of": as_of, "currency": "KES", "start": "2026-01-01", "end": "2026-12-31", "materiality": "10000", "vote_heads": [head]}))


def test_steady_spending_is_on_track():
    res = budget([100000] * 7)
    assert res.rows[0].status == "ON_TRACK" and res.rows[0].forecast == Decimal(1200000) and res.findings == []


def test_heading_over_budget():
    res = budget([120000, 130000, 125000, 135000, 140000, 150000, 160000])
    [f] = res.findings
    row = res.rows[0]
    assert f.rule == "BUDGET_FORECAST_OVERRUN" and row.status == "LIKELY_OVER"
    assert f.exposure == row.forecast - row.appropriation and row.low <= row.forecast <= row.high


def test_already_over_counts_orders():
    [f] = budget([150000] * 7, committed="200000").findings
    assert f.rule == "BUDGET_OVERRUN" and f.exposure == Decimal(50000) and f.confidence == 0.95


def test_underused_only_after_half_the_period():
    assert budget([20000] * 7).findings[0].rule == "BUDGET_UNDERUSED"
    assert budget([20000] * 3, as_of="2026-03-31").findings == []


def test_too_early_and_no_budget():
    assert budget([], actual="5000", as_of="2026-01-20").rows[0].status == "TOO_EARLY"
    assert budget([1000] * 7, appropriation="0").rows[0].status == "NO_BUDGET"


def test_forecast_never_below_what_is_committed():
    row = budget([10000] * 7, committed="900000").rows[0]
    assert row.forecast == Decimal(970000) and row.low >= row.forecast


START = date(2026, 12, 7)


def cash(opening="1000000", known=(), history=(), **kw):
    weeks = [{"week": i + 1, "start": str(START + timedelta(7 * i)), "end": str(START + timedelta(7 * i + 6)), "inflow": str(a), "outflow": str(b)} for i, (a, b) in enumerate(known)]
    hist = [{"start": str(START - timedelta(7 * (len(history) - i))), "inflow": str(a), "outflow": str(b)} for i, (a, b) in enumerate(history)]
    body = {"as_of": str(START), "currency": "KES", "materiality": "10000", "minimum_cash": "0", "opening": opening, "known": weeks, "history": hist, **kw}
    return forecast_cash(CashFlowRequest.model_validate(body))


def test_without_history_only_booked_items_are_shown():
    res = cash(known=[(100, 200), (300, 100)])
    assert not res.forecast.trend_used and res.forecast.weeks[1].closing_expected == Decimal(1000100)
    assert res.forecast.weeks[0].closing_cautious is None and "12 weeks" in res.notes[0]


def test_usual_level_fills_the_later_weeks_but_not_on_top_of_a_backlog():
    res = cash(known=[(500, 0), (0, 0), (0, 0), (0, 0), (0, 0), (0, 0)], history=[(100, 100)] * 20)
    expected = [int(w.expected_in) for w in res.forecast.weeks]
    assert expected == [500, 0, 0, 0, 0, 100], "five weeks' worth of overdue receipts comes before new ones"
    assert res.forecast.error_in == pytest.approx(0)


def test_every_week_adds_up():
    history = [(90000 + 7000 * (i % 5), 85000 + 240000 * (i % 4 == 0)) for i in range(30)]
    res = cash(known=[(50000, 70000)] * 13, history=history)
    balance = Decimal(1000000)
    for w in res.forecast.weeks:
        balance += w.expected_in - w.expected_out
        assert w.closing_expected == balance and w.closing_cautious < balance


def test_monthly_salaries_stay_in_the_level():
    name, level, _, _ = choose([400.0 if i % 4 == 0 else 0.0 for i in range(32)])
    assert level == pytest.approx(100, rel=0.35), name


def test_shortfall_and_at_risk():
    [f] = cash(opening="100000", known=[(0, 40000), (0, 40000), (0, 40000), (90000, 0)]).findings
    assert f.rule == "LIQUIDITY_SHORTFALL" and f.exposure == Decimal(20000) and "week 3" in f.explanation
    swings = [(20000 + 80000 * (i % 3), 100000) for i in range(30)]
    risky = cash(opening="90000", known=[(0, 0)] * 8, history=swings).findings
    assert [f.rule for f in risky] in (["LIQUIDITY_AT_RISK"], ["LIQUIDITY_SHORTFALL"])


def test_late_payer_is_judged_by_its_own_habit():
    overdue = [{"id": "a", "amount": "60000", "days_overdue": 80}, {"id": "b", "amount": "9000", "days_overdue": 20}]
    punctual = cash(known=[(0, 0)], payers=[{"party": "p", "usual_delay_days": 10, "receipts": 9, "overdue": overdue}]).findings
    assert [(f.rule, f.exposure, len(f.refs)) for f in punctual] == [("DELAYED_RECEIVABLE", Decimal(60000), 1)]
    assert cash(known=[(0, 0)], payers=[{"party": "p", "usual_delay_days": 60, "receipts": 9, "overdue": overdue}]).findings == []


def test_falling_collections():
    months = [{"period": f"2026-{m:02d}", "billed": "100000", "collected": "90000" if m < 7 else "50000"} for m in range(1, 9)]
    [f] = cash(known=[(0, 0)], collections=months).findings
    assert f.rule == "COLLECTIONS_FALLING" and f.exposure == Decimal(80000)


def test_a_vote_head_that_starts_late_is_forecast_to_the_end_of_the_year_only():
    res = budget([100000] * 4, first=8, as_of="2026-11-30")
    assert res.rows[0].forecast == Decimal(500000)  # four months spent and one to come, not eight
