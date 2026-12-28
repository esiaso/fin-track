import random
from datetime import date, timedelta
from decimal import Decimal

from fintrack_intelligence.anomalies import detect
from fintrack_intelligence.schemas import AnomalyRequest

AS_OF = date(2026, 11, 30)


def txn(i, kind, day, amount, **kw):
    return {"id": f"{kind}-{i}", "kind": kind, "date": str(day), "amount": str(amount), **kw}


def run(transactions=(), series=(), **kw):
    body = {
        "as_of": str(AS_OF), "currency": "KES", "materiality": "10000", "dual_release_above": "1000000",
        "transactions": list(transactions), "expense_series": list(series), **kw,
    }  # fmt: skip
    return detect(AnomalyRequest.model_validate(body))


def rules(res):
    return [f.rule for f in res.findings]


def back(n):
    return AS_OF - timedelta(days=n)


def test_duplicate_invoice_with_a_typing_slip():
    res = run([txn(1, "AP_INVOICE", back(20), 50000, party="s1", number_key="INV1041A"), txn(2, "AP_INVOICE", back(15), 50000, party="s1", number_key="INV1014A")])
    [f] = res.findings
    assert f.rule == "DUPLICATE_INVOICE" and f.exposure == Decimal(50000) and f.confidence > 0.9
    assert [(r.id, r.role) for r in f.refs] == [("AP_INVOICE-2", "SUSPECT"), ("AP_INVOICE-1", "COMPARISON")]


def test_monthly_bill_of_the_same_amount_is_not_a_duplicate():
    rent = [txn(m, "AP_INVOICE", back(30 * m), 250000, party="landlord", number_key=f"RENT{70 - m}") for m in range(8)]
    assert rules(run(rent)) == []


def test_other_supplier_or_amount_is_not_a_duplicate():
    a = txn(1, "AP_INVOICE", back(3), 50000, party="s1", number_key="INV1041")
    assert rules(run([a, {**a, "id": "x", "party": "s2"}, {**a, "id": "y", "amount": "50000.01"}])) == []


def test_duplicate_payment_needs_two_runs():
    a = txn(1, "AP_PAYMENT", back(9), 80000, party="s1", number_key="A77", group="run1")
    b = txn(2, "AP_PAYMENT", back(5), 80000, party="s1", number_key="B12", group="run2")
    assert rules(run([a, b])) == ["DUPLICATE_PAYMENT"]
    assert rules(run([a, {**b, "group": "run1"}])) == []


def test_repeated_keys():
    r = [txn(i, "RECEIPT", back(4), 15000, same_key="QGH7TR") for i in (1, 2)]
    j = [txn(i, "JOURNAL", back(4 - i), 30000, same_key="digest") for i in (1, 2)]
    b = [txn(i, "BANK_LINE", back(4), 12000, same_key="TX9", group="b1", direction="OUT") for i in (1, 2)]
    assert sorted(rules(run(r + j + b))) == ["DUPLICATE_BANK_LINE", "DUPLICATE_JOURNAL", "DUPLICATE_RECEIPT"]
    later = [txn(1, "JOURNAL", back(35), 30000, same_key="digest"), txn(2, "JOURNAL", back(4), 30000, same_key="digest")]
    assert rules(run(later)) == [], "the same journal every month is a standing entry"


def test_unusual_payment_amount_states_the_excess():
    usual = [txn(i, "AP_PAYMENT", back(10 * i + 10), 40000 + i * 500, party="s1", group=f"r{i}", number_key=f"N{i}") for i in range(12)]
    res = run([*usual, txn(99, "AP_PAYMENT", back(2), 400000, party="s1", group="r99", number_key="N99")])
    [f] = [f for f in res.findings if f.rule == "UNUSUAL_PAYMENT_AMOUNT"]
    assert f.refs[0].id == "AP_PAYMENT-99" and f.exposure == Decimal(400000) - Decimal(42750)
    assert f.risk in ("HIGH", "CRITICAL")


def test_short_history_is_reported_not_guessed():
    res = run([txn(1, "AP_PAYMENT", back(30), 1000, party="s"), txn(2, "AP_PAYMENT", back(2), 900000, party="s", group="z")])
    assert rules(res) == [] and res.tested["UNUSUAL_PAYMENT_AMOUNT"] == 0
    assert "unusual payment amount" in res.notes[0]


def test_old_records_are_history_only():
    assert rules(run([txn(i, "RECEIPT", back(200), 15000, same_key="Q") for i in (1, 2)])) == []


def test_a_burst_of_payments_keeps_its_identity_from_day_to_day():
    steady = [txn(i, "AP_PAYMENT", AS_OF - timedelta(days=7 * i + 14), 21000 + 991 * i, party="s1", group=f"r{i}", number_key=f"M{i * 53}") for i in range(12)]
    burst = [txn(100 + i, "AP_PAYMENT", AS_OF - timedelta(days=6 - i), 23000 + 1777 * i, party="s1", group=f"b{i}", number_key=f"W{i * 71}") for i in range(6)]
    keys = [[f.key for f in run([*steady, *burst], as_of=str(day)).findings if f.rule == "UNUSUAL_PAYMENT_FREQUENCY"] for day in (AS_OF, AS_OF + timedelta(days=3))]
    assert keys[0] == keys[1] and len(keys[0]) == 1


def test_split_below_the_two_signatory_limit():
    a = txn(1, "AP_PAYMENT", back(6), 700000, party="s1", group="r1", number_key="A1")
    b = txn(2, "AP_PAYMENT", back(4), 650000, party="s1", group="r2", number_key="A9")
    [f] = run([a, b]).findings
    assert f.rule == "SPLIT_BELOW_LIMIT" and f.exposure == Decimal(1350000) and len(f.refs) == 2
    assert rules(run([a, {**b, "amount": "100000"}])) == []


def test_journal_needs_several_signs():
    late_night = txn(1, "JOURNAL", back(45), 200000, created_local="2026-11-15T23:10:00", flags=["TOUCHES_REVENUE"])
    ordinary = txn(2, "JOURNAL", back(3), 200000, created_local=f"{back(3)}T10:00:00")
    [f] = run([late_night, ordinary]).findings
    assert f.rule == "SUSPICIOUS_JOURNAL" and f.refs[0].id == "JOURNAL-1"
    assert "None of these is wrong by itself" in f.explanation


def test_supplier_on_a_new_account():
    old = [txn(i, "AP_INVOICE", back(20 * i + 20), 30000 + 137 * i, party="s1", account="6000", number_key=f"K{i * 40}") for i in range(9)]
    assert rules(run([*old, txn(50, "AP_INVOICE", back(1), 45000, party="s1", account="6100", number_key="K999")])) == ["SUPPLIER_NEW_ACCOUNT"]


def series(*amounts, domain="LEDGER"):
    points = [{"period": f"2026-{m:02d}", "amount": str(a)} for m, a in enumerate(amounts, start=11 - len(amounts))]
    return {"key": "k", "domain": domain, "account": "6100", "points": points}


def test_expenditure_trend_up_down_and_steady():
    up = run(series=[series(100000, 104000, 98000, 101000, 99000, 103000, 190000, domain="PAYROLL")]).findings
    assert [f.rule for f in up] == ["EXPENDITURE_TREND"] and up[0].domain == "PAYROLL" and up[0].exposure == Decimal(89500)
    assert "below" in run(series=[series(100000, 104000, 98000, 101000, 99000, 0)]).findings[0].title
    assert rules(run(series=[series(100000, 104000, 98000, 101000, 99000, 112000)])) == []
    assert rules(run(series=[series(100000, 100000, 500000)])) == [], "two months are not a pattern"


def test_ordinary_activity_stays_quiet():
    """A year of ordinary, varied payments: fewer than one false alarm in a hundred records."""
    rng = random.Random(7)
    rows = [
        txn(i, "AP_PAYMENT", back(rng.randrange(365)), round(rng.lognormvariate(11, 0.45), 2), party=f"s{i % 25}", group=f"r{i}", number_key=f"Z{i * 37}")
        for i in range(1500)
    ]  # fmt: skip
    assert len(run(rows).findings) < 15


def test_exposure_never_exceeds_the_records_behind_it():
    rng = random.Random(3)
    rows = [txn(i, "BANK_LINE", back(rng.randrange(120)), round(rng.lognormvariate(10, 0.5) * (40 if i % 50 == 0 else 1), 2), group="b", direction="OUT") for i in range(400)]
    amounts = {r["id"]: Decimal(r["amount"]) for r in rows}
    found = run(rows).findings
    assert found
    for f in found:
        assert f.exposure <= sum(amounts[r.id] for r in f.refs if r.role == "SUSPECT")
