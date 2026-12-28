"""Anomaly detection. Every rule compares records with their own history and says in words why it fired."""

from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from datetime import date, timedelta
from decimal import Decimal
from itertools import pairwise
from statistics import median

from . import ENGINE_VERSION
from .money import ZERO, q4, show
from .risk import classify
from .schemas import AnomalyRequest, AnomalyResponse, Domain, Evidence, ExpenseSeries, Finding, Ref, Transaction
from .stats import OUTLIER_SCORE, nearly_same_number, outlier_confidence, outlier_score, sequential

MIN_HISTORY = 8
MIN_MONTHS = 5
DOMAIN: dict[str, Domain] = {
    "AP_INVOICE": "AP",
    "AP_PAYMENT": "AP",
    "RECEIPT": "AR",
    "WRITE_OFF": "AR",
    "CREDIT_NOTE": "AR",
    "BANK_LINE": "CASH",
    "JOURNAL": "LEDGER",
}


def money(label: str, value: Decimal) -> Evidence:
    return Evidence(label=label, kind="MONEY", value=format(q4(value), "f"))


def count(label: str, value: int) -> Evidence:
    return Evidence(label=label, kind="COUNT", value=str(value))


def times(label: str, value: float) -> Evidence:
    return Evidence(label=label, kind="TIMES", value=f"{value:.1f}")


def days(label: str, value: int) -> Evidence:
    return Evidence(label=label, kind="DAYS", value=str(value))


def text(label: str, value: str) -> Evidence:
    return Evidence(label=label, kind="TEXT", value=value)


def _monday(day: date) -> date:
    return day - timedelta(days=day.weekday())


class Detector:
    def __init__(self, req: AnomalyRequest) -> None:
        self.req = req
        self.since = req.as_of - timedelta(days=req.window_days - 1)
        self.findings: list[Finding] = []
        self.tested: dict[str, int] = {}
        self.by_kind: dict[str, list[Transaction]] = defaultdict(list)
        for t in sorted(req.transactions, key=lambda t: (t.date, t.id)):
            if t.date <= req.as_of:
                self.by_kind[t.kind].append(t)

    def recent(self, t: Transaction) -> bool:
        return t.date >= self.since

    def cash(self, value: Decimal) -> str:
        return show(value, self.req.currency)

    def add(
        self, *, rule: str, category: str, title: str, suspect: Transaction, others: Iterable[Transaction] = (), exposure: Decimal,
        confidence: float, evidence: list[Evidence], explanation: str, recommendation: str, suspects: Iterable[Transaction] = (), key: str | None = None,
    ) -> None:
        if exposure < self.req.materiality:
            return
        refs = [Ref(id=suspect.id, role="SUSPECT")]
        refs += [Ref(id=t.id, role="SUSPECT") for t in suspects] + [Ref(id=t.id, role="COMPARISON") for t in others]
        self.findings.append(
            Finding(
                rule=rule, category=category, domain=DOMAIN[suspect.kind], title=title, period=suspect.date.strftime("%Y-%m"), refs=refs,
                key=key or "|".join(sorted(r.id for r in refs)),
                party=suspect.party, account=suspect.account, facility=suspect.facility, department=suspect.department,
                exposure=q4(exposure), risk=classify(exposure, self.req.materiality, confidence), confidence=confidence,
                evidence=evidence, explanation=explanation, recommendation=recommendation,
            )
        )  # fmt: skip

    # ── duplicates ──

    def duplicate_invoices(self) -> None:
        groups: dict[tuple, list[Transaction]] = defaultdict(list)
        for t in self.by_kind["AP_INVOICE"]:
            groups[(t.party, t.amount)].append(t)
        for same in groups.values():
            for i, later in enumerate(same):
                if not self.recent(later):
                    continue
                for earlier in reversed(same[:i]):
                    gap = (later.date - earlier.date).days
                    if gap > 60:
                        break
                    a, b = later.number_key or "", earlier.number_key or ""
                    in_sequence = sequential(a, b)
                    alike = bool(a and b) and nearly_same_number(a, b) and not in_sequence
                    if alike:
                        confidence, why = (0.92 if gap <= 7 else 0.85), "their numbers are the same but for one typing slip"
                    elif gap == 0:
                        confidence, why = (0.55 if in_sequence else 0.75), "they carry the same date"
                    else:
                        continue
                    self.add(
                        rule="DUPLICATE_INVOICE", category="DUPLICATE_TRANSACTION", title="Supplier invoice may be entered twice",
                        suspect=later, others=[earlier], exposure=later.amount, confidence=confidence,
                        evidence=[money("Amount of each invoice", later.amount), days("Days between the invoice dates", gap), text("Why they look alike", why.capitalize())],
                        explanation=f"{{T1}} and {{T2}} from {{PARTY}} are both for {self.cash(later.amount)}, dated {gap} days apart, and {why}. If they are the same bill, paying both would overpay the supplier by {self.cash(later.amount)}.",
                        recommendation="Compare both documents with the delivery note. If they are the same bill, hold the later one and ask the supplier for a credit note through SupplyTrack.",
                    )  # fmt: skip
                    break
        self.tested["DUPLICATE_INVOICE"] = sum(1 for t in self.by_kind["AP_INVOICE"] if self.recent(t))

    def duplicate_payments(self) -> None:
        groups: dict[tuple, list[Transaction]] = defaultdict(list)
        for t in self.by_kind["AP_PAYMENT"]:
            groups[(t.party, t.amount)].append(t)
        for same in groups.values():
            for earlier, later in pairwise(same):
                gap = (later.date - earlier.date).days
                if not self.recent(later) or later.group == earlier.group or gap > 10:
                    continue
                a, b = later.number_key or "", earlier.number_key or ""
                alike = bool(a and b) and nearly_same_number(a, b) and not sequential(a, b)
                same_ref = bool(later.same_key) and later.same_key == earlier.same_key
                confidence = 0.92 if alike or same_ref else 0.62
                self.add(
                    rule="DUPLICATE_PAYMENT", category="DUPLICATE_TRANSACTION", title="Supplier may have been paid twice",
                    suspect=later, others=[earlier], exposure=later.amount, confidence=confidence,
                    evidence=[money("Amount of each payment", later.amount), days("Days between the payments", gap), text("Invoice numbers", "The same but for one typing slip" if alike else "Different")],
                    explanation=f"{{PARTY}} was paid {self.cash(later.amount)} twice, {gap} days apart, in two separate payment runs ({{T2}}, then {{T1}}). The second payment is at risk if both settle the same bill.",
                    recommendation="Check what each payment settled. If the second was not owed, agree a refund or a credit note with the supplier before the next payment run.",
                )  # fmt: skip
        self.tested["DUPLICATE_PAYMENT"] = sum(1 for t in self.by_kind["AP_PAYMENT"] if self.recent(t))

    def duplicate_keys(self) -> None:
        """Receipts, bank lines and journals that carry the same identifying key."""
        texts: dict[str, tuple[str, str, float, int | None, str, str]] = {
            "RECEIPT": (
                "DUPLICATE_RECEIPT", "Receipt may be recorded twice", 0.88, None,
                "{T1} and {T2} are both for %s and carry the same payment reference. Money received once may have been recorded twice, which would understate what debtors owe.",
                "Match both receipts to the bank or M-PESA statement. If only one arrived, ask CliniTrack to reverse the other.",
            ),
            "BANK_LINE": (
                "DUPLICATE_BANK_LINE", "Bank movement appears twice", 0.8, None,
                "Two statement lines ({T1} and {T2}) show the same movement of %s on the same bank account with the same bank reference.",
                "Ask the bank whether the movement happened twice. If it did not, claim the second amount back; if the statement was loaded twice, correct the import.",
            ),
            "JOURNAL": (
                "DUPLICATE_JOURNAL", "Manual journal may be posted twice", 0.82, 7,
                "{T1} and {T2} are manual journals with the same accounts and the same amounts, totalling %s each, entered within a week of each other.",
                "Check the supporting documents of both journals. If they record the same event, prepare a correcting journal for approval.",
            ),
        }  # fmt: skip
        for kind, (rule, title, confidence, limit, why, action) in texts.items():
            groups: dict[tuple, list[Transaction]] = defaultdict(list)
            for t in self.by_kind[kind]:
                if t.same_key:
                    groups[(t.same_key, t.amount, t.direction, t.group if kind == "BANK_LINE" else None)].append(t)
            for same in groups.values():
                for earlier, later in pairwise(same):
                    gap = (later.date - earlier.date).days
                    if not self.recent(later) or (limit is not None and gap > limit):
                        continue
                    self.add(
                        rule=rule, category="DUPLICATE_TRANSACTION", title=title, suspect=later, others=[earlier], exposure=later.amount, confidence=confidence,
                        evidence=[money("Amount of each", later.amount), days("Days between them", gap)],
                        explanation=why % self.cash(later.amount), recommendation=action,
                    )  # fmt: skip
            self.tested[rule] = sum(len(g) for g in groups.values())

    # ── amounts and frequency ──

    def unusual_amounts(self) -> None:
        self._outliers(
            "AP_PAYMENT", lambda t: t.party, "UNUSUAL_PAYMENT_AMOUNT", "UNUSUAL_SUPPLIER_PAYMENT", "Payment far above this supplier's usual", 2.0,
            "{T1} paid {PARTY} %s. The usual payment to this supplier is about %s, so this one is %.1f times as large.",
            "Check the invoices and approvals behind the payment, and confirm the supplier's bank details have not changed.",
        )  # fmt: skip
        self._outliers(
            "BANK_LINE", lambda t: (t.group, t.direction), "UNUSUAL_CASH_MOVEMENT", "UNUSUAL_CASH_MOVEMENT", "Unusually large bank movement", 5.0,
            "{T1} moved %s through the bank account. A typical movement in that direction is about %s, so this one is %.1f times as large.",
            "Trace the movement to its payment run, transfer or receipt, and finish its bank reconciliation if it is still open.",
        )  # fmt: skip

    def _outliers(self, kind: str, key: Callable, rule: str, category: str, title: str, ratio: float, why: str, action: str) -> None:
        groups: dict[object, list[Transaction]] = defaultdict(list)
        for t in self.by_kind[kind]:
            groups[key(t)].append(t)
        tested = 0
        for rows in groups.values():
            amounts = [float(t.amount) for t in rows]
            for i, t in enumerate(rows):
                # Compared with everything else for the same party, so one large payment does not hide in its own average.
                if not self.recent(t) or len(rows) - 1 < MIN_HISTORY:
                    continue
                tested += 1
                if t.amount < self.req.materiality:
                    continue
                history = amounts[:i] + amounts[i + 1 :]
                usual = q4(Decimal(str(median(history))))
                score = outlier_score(float(t.amount), history)
                if score < OUTLIER_SCORE or t.amount < usual * Decimal(str(ratio)):
                    continue
                multiple = float(t.amount / usual)
                evidence = [money("Amount", t.amount), money("Usual amount (median)", usual), times("Times the usual amount", multiple), count("Earlier and later records compared", len(history))]
                if "UNMATCHED" in t.flags:
                    evidence.append(text("Bank reconciliation", "Not matched to the ledger yet"))
                self.add(
                    rule=rule, category=category, title=title, suspect=t, exposure=t.amount - usual, confidence=outlier_confidence(score, len(history)),
                    evidence=evidence, explanation=why % (self.cash(t.amount), self.cash(usual), multiple), recommendation=action,
                )  # fmt: skip
        self.tested[rule] = tested

    def new_supplier_payments(self) -> None:
        payments = self.by_kind["AP_PAYMENT"]
        self.tested["NEW_SUPPLIER_LARGE_PAYMENT"] = 0
        if len(payments) < 20:
            return
        ranked = sorted(t.amount for t in payments)
        large = ranked[int(len(ranked) * 0.9)]
        seen: set[str | None] = set()
        for t in payments:
            first = t.party not in seen
            seen.add(t.party)
            if not first or not self.recent(t) or t.party_since is None:
                continue
            self.tested["NEW_SUPPLIER_LARGE_PAYMENT"] += 1
            age = (t.date - t.party_since).days
            if age > 30 or t.amount < large:
                continue
            self.add(
                rule="NEW_SUPPLIER_LARGE_PAYMENT", category="UNUSUAL_SUPPLIER_PAYMENT", title="Large first payment to a new supplier",
                suspect=t, exposure=t.amount, confidence=0.65,
                evidence=[money("Amount", t.amount), days("Days since the supplier was registered", age), money("Nine in ten payments are below", large)],
                explanation=f"{{T1}} is the first payment to {{PARTY}}, who was registered {age} days before it. At {self.cash(t.amount)} it is among the largest tenth of all supplier payments.",
                recommendation="Confirm the supplier's registration, tax PIN and bank details with a contact other than the one on the invoice.",
            )  # fmt: skip

    def payment_frequency(self) -> None:
        groups: dict[str | None, list[Transaction]] = defaultdict(list)
        for t in self.by_kind["AP_PAYMENT"]:
            groups[t.party].append(t)
        tested = split_tested = 0
        for rows in groups.values():
            # Calendar weeks, so the same week keeps its name from one day's run to the next.
            weeks = Counter(_monday(t.date) for t in rows)
            first, last = min(weeks), _monday(self.req.as_of)
            span = [first + timedelta(days=7 * i) for i in range((last - first).days // 7 + 1)]
            if len(span) >= MIN_HISTORY:
                tested += 1
                for week, n in weeks.items():
                    usual = median(weeks.get(w, 0) for w in span if w != week)
                    if week < self.since or n < 5 or n < 3 * max(usual, 1):
                        continue
                    hit = [t for t in rows if _monday(t.date) == week]
                    total = sum((t.amount for t in hit), ZERO)
                    self.add(
                        key=f"{hit[0].party}|{week}", rule="UNUSUAL_PAYMENT_FREQUENCY", category="UNUSUAL_FREQUENCY", title="More payments than usual to one supplier",
                        suspect=hit[-1], suspects=hit[:-1], exposure=total, confidence=0.65,
                        evidence=[count("Payments in the week", n), count("Usual payments in a week", int(usual)), money("Paid in the week", total)],
                        explanation=f"{{PARTY}} received {n} payments totalling {self.cash(total)} in one week. The usual number is {int(usual)}.",
                        recommendation="Check why the payments were not combined, and that each settles a different approved invoice.",
                    )  # fmt: skip
            limit = self.req.dual_release_above
            if limit <= 0:
                continue
            runs: dict[str | None, list[Transaction]] = defaultdict(list)
            for t in rows:
                runs[t.group].append(t)
            ordered = sorted(runs.values(), key=lambda r: (r[0].date, r[0].id))
            split_tested += len(ordered)
            used: set[int] = set()
            for i, start in enumerate(ordered):
                if i in used:
                    continue
                near = [k for k in range(i, len(ordered)) if (ordered[k][0].date - start[0].date).days <= 5]
                sums = [sum((t.amount for t in ordered[k]), ZERO) for k in near]
                total = sum(sums, ZERO)
                # Each share close under the limit, together over it: what a split payment looks like.
                if len(near) < 2 or total <= limit or any(s > limit or s < limit / 2 for s in sums) or not self.recent(ordered[near[-1]][0]):
                    continue
                used.update(near)
                hit = [t for k in near for t in ordered[k]]
                self.add(
                    key=f"{start[0].party}|{start[0].group}", rule="SPLIT_BELOW_LIMIT", category="OUTSIDE_PATTERN", title="Payments split just under the two-signatory limit",
                    suspect=hit[-1], suspects=hit[:-1], exposure=total, confidence=0.7,
                    evidence=[count("Payment runs within five days", len(near)), money("Paid in total", total), money("Two signatories needed above", limit)],
                    explanation=f"{{PARTY}} was paid {self.cash(total)} through {len(near)} payment runs within five days. Each was under the {self.cash(limit)} limit above which two people must release a payment; together they are over it.",
                    recommendation="Ask who planned the runs why they were separate, and have a second signatory review the payments.",
                )  # fmt: skip
        self.tested["UNUSUAL_PAYMENT_FREQUENCY"] = tested
        self.tested["SPLIT_BELOW_LIMIT"] = split_tested

    # ── adjustments and patterns ──

    def adjustments(self) -> None:
        journals = self.by_kind["JOURNAL"]
        amounts = [float(t.amount) for t in journals]
        self.tested["SUSPICIOUS_JOURNAL"] = sum(1 for t in journals if self.recent(t))
        for i, t in enumerate(journals):
            if not self.recent(t) or t.amount < self.req.materiality:
                continue
            signs: list[tuple[int, str]] = []
            if t.created_local is not None:
                late = (t.created_local.date() - t.date).days
                if late > 10 and t.created_local.strftime("%Y-%m") != t.date.strftime("%Y-%m"):
                    signs.append((2, f"it was entered {late} days after its date, in a later month"))
                if t.created_local.weekday() >= 5 or not 6 <= t.created_local.hour < 20:
                    signs.append((1, "it was entered at night or at a weekend"))
            if t.amount % 10_000 == 0:
                signs.append((1, "it is a round amount"))
            if "TOUCHES_REVENUE" in t.flags:
                signs.append((1, "it changes revenue by hand"))
            history = amounts[:i] + amounts[i + 1 :]
            if len(history) >= MIN_HISTORY and outlier_score(float(t.amount), history) >= OUTLIER_SCORE:
                signs.append((2, "it is far larger than other manual journals"))
            points = sum(p for p, _ in signs)
            if points < 3:
                continue
            reasons = [s for _, s in signs]
            joined = reasons[0] if len(reasons) == 1 else "; ".join(reasons[:-1]) + "; and " + reasons[-1]
            self.add(
                rule="SUSPICIOUS_JOURNAL", category="SUSPICIOUS_ADJUSTMENT", title="Manual journal needs a second look", suspect=t,
                exposure=t.amount, confidence=round(min(0.9, 0.45 + 0.08 * points), 2),
                evidence=[money("Journal total", t.amount), *(text("Sign", r[0].upper() + r[1:]) for r in reasons)],
                explanation=f"{{T1}} for {self.cash(t.amount)} stands out because {joined}. None of these is wrong by itself; together they are worth checking.",
                recommendation="Review the journal's supporting document and approval, and record why it was needed.",
            )  # fmt: skip
        for kind, rule, noun in (("WRITE_OFF", "UNUSUAL_WRITE_OFF", "write-off"), ("CREDIT_NOTE", "UNUSUAL_CREDIT_NOTE", "credit note")):
            self._outliers(
                kind, lambda t: None, rule, "SUSPICIOUS_ADJUSTMENT", f"Unusually large {noun}", 3.0,
                "{T1} is a " + noun + " of %s. A typical one is about %s, so this one is %.1f times as large.",
                f"Check who asked for the {noun}, the reason given and the approval, and whether the debt could still have been collected.",
            )  # fmt: skip

    def supplier_new_account(self) -> None:
        groups: dict[str | None, list[Transaction]] = defaultdict(list)
        for t in self.by_kind["AP_INVOICE"]:
            if t.account:
                groups[t.party].append(t)
        tested = 0
        for rows in groups.values():
            for i, t in enumerate(rows):
                earlier = rows[:i]
                if not self.recent(t) or len(earlier) < MIN_HISTORY:
                    continue
                tested += 1
                if any(e.account == t.account for e in earlier):
                    continue
                accounts = len({e.account for e in earlier})
                if accounts > 2:
                    continue
                self.add(
                    rule="SUPPLIER_NEW_ACCOUNT", category="OUTSIDE_PATTERN", title="Supplier charged to an account never used for them", suspect=t,
                    exposure=t.amount, confidence=0.62,
                    evidence=[money("Invoice amount", t.amount), count("Earlier invoices from this supplier", len(earlier)), count("Accounts those were charged to", accounts)],
                    explanation=f"{{T1}} from {{PARTY}} was charged to {{ACCOUNT}}. None of the supplier's {len(earlier)} earlier invoices used that account.",
                    recommendation="Confirm the coding with the department that ordered. If it is wrong, prepare a reclassification journal for approval.",
                )  # fmt: skip
        self.tested["SUPPLIER_NEW_ACCOUNT"] = tested

    # ── spending trends ──

    def expenditure_trends(self) -> None:
        tested = 0
        for s in self.req.expense_series:
            points = sorted(s.points, key=lambda p: p.period)
            history = [p.amount for p in points[:-1] if p.amount > 0]
            if len(history) < MIN_MONTHS:
                continue
            tested += 1
            self._trend(s, points[-1].period, points[-1].amount, history)
        self.tested["EXPENDITURE_TREND"] = tested

    def _trend(self, s: ExpenseSeries, period: str, latest: Decimal, history: list[Decimal]) -> None:
        usual = q4(Decimal(str(median(history))))
        change = latest - usual
        if abs(change) < self.req.materiality or abs(change) < usual * Decimal("0.3"):
            return
        score = outlier_score(float(latest), [float(h) for h in history]) if latest > 0 else -99.0
        if abs(score) < OUTLIER_SCORE:
            return
        up = change > 0
        confidence = outlier_confidence(score, len(history)) if up else 0.6
        share = abs(change) / usual * 100
        self.findings.append(
            Finding(
                rule="EXPENDITURE_TREND", category="EXPENDITURE_TREND", domain=s.domain, title="Spending well above its usual level" if up else "Spending well below its usual level",
                period=period, key=f"{s.key}|{period}", subject=s.key, account=s.account, facility=s.facility, department=s.department, exposure=q4(abs(change)),
                risk=classify(abs(change), self.req.materiality, confidence), confidence=confidence,
                evidence=[
                    money("Spent in the month", latest), money("Usual month (median)", usual),
                    Evidence(label="Change from usual", kind="PERCENT", value=f"{'+' if up else '-'}{share:.0f}"), count("Months compared", len(history)),
                ],
                explanation=f"{{ACCOUNT}} at {{PLACE}} came to {self.cash(latest)} in the month, {share:.0f}% {'above' if up else 'below'} its usual {self.cash(usual)}."
                + ("" if up else " An invoice or accrual may be missing."),
                recommendation="Go through the month's largest entries and confirm the increase with the head of the department." if up
                else "Check for invoices not yet received and post the accrual if one is missing.",
            )
        )  # fmt: skip

    def run(self) -> AnomalyResponse:
        self.duplicate_invoices()
        self.duplicate_payments()
        self.duplicate_keys()
        self.unusual_amounts()
        self.new_supplier_payments()
        self.payment_frequency()
        self.adjustments()
        self.supplier_new_account()
        self.expenditure_trends()
        idle = sorted(rule for rule, n in self.tested.items() if n == 0)
        notes = [f"No records to check, or too little history, for: {', '.join(rule.replace('_', ' ').lower() for rule in idle)}."] if idle else []
        self.findings.sort(key=lambda f: (-f.exposure * Decimal(str(f.confidence)), f.rule))
        return AnomalyResponse(engine_version=ENGINE_VERSION, findings=self.findings, tested=self.tested, notes=notes)


def detect(req: AnomalyRequest) -> AnomalyResponse:
    return Detector(req).run()
