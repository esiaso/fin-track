import json
from types import SimpleNamespace

import anthropic
import httpx2
import pytest
from fastapi.testclient import TestClient

from fintrack_intelligence.explain import ClaudeReworder, explain, problem_with
from fintrack_intelligence.main import app
from fintrack_intelligence.schemas import ExplanationRequest

client = TestClient(app)
AUTH = {"Authorization": "Bearer test-token-0123456789"}
FINDING = {
    "rule": "DUPLICATE_INVOICE", "title": "Supplier invoice may be entered twice", "risk": "HIGH", "currency": "KES", "exposure": "50000.0000",
    "evidence": [{"label": "Amount of each invoice", "kind": "MONEY", "value": "50000.0000"}, {"label": "Days between", "kind": "DAYS", "value": "5"}],
    "explanation": "{T1} and {T2} from {PARTY} are both for KES 50,000.00, dated 5 days apart.",
    "recommendation": "Compare both documents.",
}  # fmt: skip
REQ = ExplanationRequest.model_validate(FINDING)
GOOD = "{PARTY} sent {T1} and {T2}, each for KES 50,000.00 and only 5 days apart. They may be one bill entered again."


def test_token_is_required():
    assert client.get("/health").json()["llm"] is False
    assert client.post("/v1/explanations", json=FINDING).status_code == 401
    assert client.post("/v1/explanations", json=FINDING, headers={"Authorization": "Bearer nope"}).status_code == 401


def test_without_a_model_the_standard_text_is_returned():
    res = client.post("/v1/explanations", json=FINDING, headers=AUTH).json()
    assert res == {"source": "TEMPLATE", "model": None, "explanation": FINDING["explanation"], "reason": None}


def test_validation_errors_do_not_echo_values():
    res = client.post("/v1/explanations", json={**FINDING, "risk": "SECRET-VALUE"}, headers=AUTH)
    assert res.status_code == 422 and "SECRET-VALUE" not in res.text


def test_money_is_a_plain_string():
    body = {
        "as_of": "2026-11-30", "currency": "KES", "start": "2026-01-01", "end": "2026-12-31", "materiality": "1", "vote_heads":
        [{"id": "v", "appropriation": "10000000000.5", "actual": "0", "available": "10000000000.5", "committed": "0", "months": []}],
    }  # fmt: skip
    assert client.post("/v1/budget", json=body, headers=AUTH).json()["rows"][0]["appropriation"] == "10000000000.5000"


@pytest.mark.parametrize(
    ("text", "problem"),
    [
        (GOOD, None),
        (GOOD.replace("50,000.00", "50,000"), None),
        (GOOD.replace("50,000.00", "100,000.00"), "figure"),
        (GOOD + " The total at stake is 2 bills.", "figure"),
        (GOOD + " Nearly half a million is at stake.", "wording"),
        (GOOD + " This looks like fraud by the clerk.", "wording"),
        (GOOD.replace("{T2}", "{T3}"), "reference"),
        (GOOD.replace("{T2}", "{T2"), "figure"),
        (GOOD + " See https://example.org for more.", "link"),
        ("Too short.", "length"),
    ],
)
def test_rewording_is_checked_against_the_evidence(text, problem):
    found = problem_with(text, REQ)
    assert (found is None) if problem is None else problem in found


def fake(reply):
    def call(payload):
        assert "{PARTY}" in payload and json.loads(payload)["risk"] == "HIGH"
        if isinstance(reply, Exception):
            raise reply
        return reply

    call.model = "test-model"
    return call


def test_only_a_checked_rewording_is_used():
    assert explain(REQ, fake(GOOD)).source == "LLM"
    bad = explain(REQ, fake(GOOD.replace("5 days", "9 days")))
    assert bad.source == "TEMPLATE" and bad.explanation == FINDING["explanation"] and "figure" in bad.reason
    assert explain(REQ, fake(None)).source == "TEMPLATE"
    down = anthropic.APIConnectionError(request=httpx2.Request("POST", "https://api.anthropic.com"))
    assert explain(REQ, fake(down)).source == "TEMPLATE"


def test_claude_request_and_unfinished_answers(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")
    sent = {}
    reply = SimpleNamespace(stop_reason="end_turn", parsed_output=SimpleNamespace(explanation=GOOD))
    r = ClaudeReworder()
    monkeypatch.setattr(r._client.beta.messages, "parse", lambda **kw: sent.update(kw) or reply)
    assert r("{}") == GOOD
    assert sent["model"] == "claude-opus-5-6" and "temperature" not in sent
    for stop in ("refusal", "max_tokens", "schema_enforcement_failed"):
        reply.stop_reason = stop
        assert r("{}") is None


def test_accepts_the_log_levels_the_node_services_use() -> None:
    from fintrack_intelligence.main import log_level

    assert [log_level(x) for x in ("trace", "WARN", "fatal", "silent", "info", "nonsense")] == [10, 30, 50, 50, 20, 20]
