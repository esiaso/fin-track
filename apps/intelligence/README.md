# FinTrack intelligence engine

A small, stateless FastAPI service. FinTrack's worker sends it figures and opaque identifiers; it answers with findings and forecasts. It has no database access. What it does and why is in [docs/finance-intelligence.md](../../docs/finance-intelligence.md).

```bash
cd apps/intelligence
python3.13 -m venv .venv && . .venv/bin/activate
pip install --require-hashes -r requirements.txt && pip install -r requirements-dev.txt

INTELLIGENCE_SERVICE_TOKEN=dev-only-intelligence-token uvicorn fintrack_intelligence.main:app --port 8000
```

Then set `INTELLIGENCE_URL=http://localhost:8000` and the same token in FinTrack's `.env`, and restart the API and the worker.

Checks: `ruff check . && mypy fintrack_intelligence && python -m pytest -q`.

After changing a dependency in `pyproject.toml`: `uv pip compile pyproject.toml --python-version 3.13 --universal --generate-hashes -o requirements.txt`.

| Setting | Meaning |
|---|---|
| `INTELLIGENCE_SERVICE_TOKEN` | Required, at least 16 characters. The service does not start without it. |
| `INTELLIGENCE_LLM_ENABLED`, `ANTHROPIC_API_KEY`, `INTELLIGENCE_LLM_MODEL` | Optional rewording of explanations by Claude. Off by default. |
| `API_DOCS_ENABLED` | `true` serves `/docs`. |
| `LOG_LEVEL` | `info` by default. |
