"""The contract between FinTrack's API and this engine. Money is always a decimal string in the base currency."""

from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, PlainSerializer

from .money import plain

Money = Annotated[Decimal, Field(max_digits=24, decimal_places=4), PlainSerializer(plain, return_type=str)]
#: Not called "date": a field of that name would hide the type.
Day = date
Period = Annotated[str, Field(pattern=r"^\d{4}-\d{2}$")]
Ident = Annotated[str, Field(min_length=1, max_length=200)]
Domain = Literal["LEDGER", "AP", "AR", "CASH", "PAYROLL", "DOCTORS", "BUDGET"]
BudgetMethod = Literal["MONTHLY_AVERAGE", "RECENT_WEIGHTED", "ELAPSED_TIME", "NONE"]
BudgetStatus = Literal["OVER", "LIKELY_OVER", "ON_TRACK", "UNDERUSED", "NO_BUDGET", "TOO_EARLY"]
Risk = Literal["LOW", "MEDIUM", "HIGH", "CRITICAL"]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ── requests ──


class Transaction(Model):
    id: Ident
    kind: Literal["AP_INVOICE", "AP_PAYMENT", "RECEIPT", "BANK_LINE", "JOURNAL", "WRITE_OFF", "CREDIT_NOTE"]
    date: Day
    amount: Money = Field(gt=0)
    #: Local wall-clock time the record was entered, when a person entered it.
    created_local: datetime | None = None
    party: Ident | None = None
    #: First day the party was known to FinTrack.
    party_since: Day | None = None
    account: Ident | None = None
    facility: Ident | None = None
    department: Ident | None = None
    #: Document number with punctuation and leading zeros removed.
    number_key: str | None = Field(default=None, max_length=200)
    #: Whatever identifies the same event twice: a payment reference, a bank transaction id, a digest of journal lines.
    same_key: str | None = Field(default=None, max_length=200)
    #: The payment run or bank account the record belongs to.
    group: Ident | None = None
    direction: Literal["IN", "OUT"] | None = None
    flags: list[Literal["UNMATCHED", "TOUCHES_REVENUE"]] = []


class SeriesPoint(Model):
    period: Period
    amount: Money


class ExpenseSeries(Model):
    """Monthly ledger movement of one expense account in one facility and department; complete months only."""

    key: Ident
    domain: Domain
    account: Ident
    facility: Ident | None = None
    department: Ident | None = None
    points: list[SeriesPoint] = Field(max_length=60)


class AnomalyRequest(Model):
    as_of: Day
    currency: str = Field(min_length=3, max_length=3)
    #: Only records dated in the last window_days raise findings; older ones are the history they are compared with.
    window_days: int = Field(default=90, ge=7, le=366)
    materiality: Money = Field(gt=0)
    #: Payment runs above this amount need two people to release them.
    dual_release_above: Money = Field(ge=0)
    transactions: list[Transaction] = Field(max_length=300_000)
    expense_series: list[ExpenseSeries] = Field(default=[], max_length=20_000)


class VoteHead(Model):
    id: Ident
    facility: Ident | None = None
    department: Ident | None = None
    appropriation: Money
    actual: Money
    #: Appropriation less everything spent, received, ordered and requested, as FinTrack's budget report shows it.
    available: Money
    #: Ordered or received and not yet in the ledger: this will be spent.
    committed: Money = Field(ge=0)
    months: list[SeriesPoint] = Field(max_length=60)


class BudgetRequest(Model):
    as_of: Day
    currency: str = Field(min_length=3, max_length=3)
    start: Day
    end: Day
    materiality: Money = Field(gt=0)
    vote_heads: list[VoteHead] = Field(max_length=5_000)


class KnownWeek(Model):
    week: int = Field(ge=1, le=26)
    start: Day
    end: Day
    inflow: Money = Field(ge=0)
    outflow: Money = Field(ge=0)


class HistoryWeek(Model):
    start: Day
    inflow: Money = Field(ge=0)
    outflow: Money = Field(ge=0)


class OverdueItem(Model):
    id: Ident
    amount: Money = Field(gt=0)
    days_overdue: int = Field(ge=0)


class PayerPosition(Model):
    party: Ident
    #: Days past the due date this payer has usually paid, weighted by amount; null without payment history.
    usual_delay_days: int | None = None
    receipts: int = Field(default=0, ge=0)
    overdue: list[OverdueItem] = Field(max_length=100_000)


class CollectionMonth(Model):
    period: Period
    billed: Money = Field(ge=0)
    collected: Money = Field(ge=0)


class CashFlowRequest(Model):
    as_of: Day
    currency: str = Field(min_length=3, max_length=3)
    materiality: Money = Field(gt=0)
    minimum_cash: Money = Field(ge=0)
    opening: Money
    known: list[KnownWeek] = Field(min_length=1, max_length=26)
    history: list[HistoryWeek] = Field(default=[], max_length=260)
    payers: list[PayerPosition] = Field(default=[], max_length=5_000)
    collections: list[CollectionMonth] = Field(default=[], max_length=60)


# ── responses ──


class Evidence(Model):
    label: str
    kind: Literal["MONEY", "PERCENT", "COUNT", "DAYS", "TIMES", "TEXT"]
    value: str


class Ref(Model):
    id: Ident
    role: Literal["SUSPECT", "COMPARISON"]


class Finding(Model):
    """Texts use tokens ({T1}, {PARTY}, {ACCOUNT}, {PLACE}) that FinTrack replaces with the real references and names."""

    rule: str
    category: str
    domain: Domain
    title: str
    period: Period
    #: What makes this finding the same one when a later run sees it again.
    key: str = Field(min_length=1, max_length=20_000)
    refs: list[Ref] = []
    #: Set when the finding is about a monthly series, a vote head or a payer rather than single records.
    subject: Ident | None = None
    party: Ident | None = None
    account: Ident | None = None
    facility: Ident | None = None
    department: Ident | None = None
    exposure: Money = Field(ge=0)
    risk: Risk
    confidence: float = Field(ge=0, le=1)
    evidence: list[Evidence]
    explanation: str
    recommendation: str


class AnomalyResponse(Model):
    engine_version: str
    findings: list[Finding]
    #: How many records or series each rule could test: a rule with too little history says so instead of staying silent.
    tested: dict[str, int]
    notes: list[str]


class BudgetForecastRow(Model):
    id: Ident
    appropriation: Money
    actual: Money
    forecast: Money
    low: Money
    high: Money
    method: BudgetMethod
    months_used: int
    status: BudgetStatus
    confidence: float


class BudgetResponse(Model):
    engine_version: str
    rows: list[BudgetForecastRow]
    findings: list[Finding]
    notes: list[str]


class ForecastWeek(Model):
    week: int
    start: Day
    end: Day
    known_in: Money
    known_out: Money
    expected_in: Money
    expected_out: Money
    closing_known: Money
    closing_expected: Money
    #: Null when there is not enough history to say how wrong the forecast usually is.
    closing_cautious: Money | None


class CashForecast(Model):
    history_weeks: int
    trend_used: bool
    method_in: str | None
    method_out: str | None
    #: Average size of the four-week forecast error in past weeks, as a share of the actual amount.
    error_in: float | None
    error_out: float | None
    weeks: list[ForecastWeek]


class CashFlowResponse(Model):
    engine_version: str
    forecast: CashForecast
    findings: list[Finding]
    notes: list[str]


class ExplanationRequest(Model):
    rule: str = Field(max_length=60)
    title: str = Field(max_length=300)
    risk: Risk
    currency: str = Field(min_length=3, max_length=3)
    exposure: Money
    evidence: list[Evidence] = Field(max_length=40)
    explanation: str = Field(max_length=4_000)
    recommendation: str = Field(max_length=2_000)


class ExplanationResponse(Model):
    source: Literal["TEMPLATE", "LLM"]
    model: str | None
    explanation: str
    #: Why the standard text was kept, when it was.
    reason: str | None = None
