"""HTTP surface. Private to FinTrack: only the API and the worker call it, with a shared bearer token."""

import hmac
import logging
import os
from collections.abc import Awaitable, Callable
from functools import lru_cache
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from . import ENGINE_VERSION
from .anomalies import detect
from .budget import forecast_budget
from .cashflow import forecast_cash
from .explain import ClaudeReworder, Reworder, explain, llm_enabled
from .schemas import (
    AnomalyRequest,
    AnomalyResponse,
    BudgetRequest,
    BudgetResponse,
    CashFlowRequest,
    CashFlowResponse,
    ExplanationRequest,
    ExplanationResponse,
)


def log_level(name: str) -> int:
    """LOG_LEVEL is shared with the Node services, whose names (trace, silent) Python does not know."""
    known = {"trace": logging.DEBUG, "debug": logging.DEBUG, "warn": logging.WARNING, "warning": logging.WARNING, "error": logging.ERROR, "fatal": logging.CRITICAL, "silent": logging.CRITICAL}
    return known.get(name.lower(), logging.INFO)


logging.basicConfig(level=log_level(os.environ.get("LOG_LEVEL", "info")))
MAX_BODY = 128 * 1024 * 1024

_docs = os.environ.get("API_DOCS_ENABLED", "false").lower() == "true"
app = FastAPI(
    title="FinTrack intelligence engine", version=ENGINE_VERSION,
    docs_url="/docs" if _docs else None, redoc_url=None, openapi_url="/openapi.json" if _docs else None,
)  # fmt: skip
bearer = HTTPBearer(auto_error=False)


def service_token() -> str:
    token = os.environ.get("INTELLIGENCE_SERVICE_TOKEN", "")
    if len(token) < 16:
        raise RuntimeError("Set INTELLIGENCE_SERVICE_TOKEN (at least 16 characters): the engine refuses to run open.")
    return token


service_token()  # fail at start-up, not at the first request


def authorised(credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)]) -> None:
    given = credentials.credentials if credentials else ""
    if not hmac.compare_digest(given.encode(), service_token().encode()):
        raise HTTPException(status_code=401, detail="Not authorised")


@lru_cache(maxsize=1)
def reworder() -> Reworder | None:
    return ClaudeReworder() if llm_enabled() else None


@app.middleware("http")
async def limit_body(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
    length = request.headers.get("content-length")
    if request.method == "POST" and (length is None or not length.isdigit() or int(length) > MAX_BODY):
        return JSONResponse({"detail": "Send a Content-Length of at most 128 MB"}, status_code=413)
    return await call_next(request)


@app.exception_handler(RequestValidationError)
async def invalid(_: Request, err: RequestValidationError) -> JSONResponse:
    # Where and what, never the value: requests hold financial records.
    problems = [{"at": ".".join(str(p) for p in e["loc"]), "problem": e["type"]} for e in err.errors()[:20]]
    return JSONResponse({"detail": problems}, status_code=422)


@app.get("/health")
def health() -> dict[str, str | bool]:
    return {"status": "ok", "engine_version": ENGINE_VERSION, "llm": llm_enabled()}


@app.post("/v1/anomalies", dependencies=[Depends(authorised)])
def anomalies(req: AnomalyRequest) -> AnomalyResponse:
    return detect(req)


@app.post("/v1/budget", dependencies=[Depends(authorised)])
def budget(req: BudgetRequest) -> BudgetResponse:
    return forecast_budget(req)


@app.post("/v1/cash-flow", dependencies=[Depends(authorised)])
def cash_flow(req: CashFlowRequest) -> CashFlowResponse:
    return forecast_cash(req)


@app.post("/v1/explanations", dependencies=[Depends(authorised)])
def explanations(req: ExplanationRequest, model: Annotated[Reworder | None, Depends(reworder)]) -> ExplanationResponse:
    return explain(req, model)
