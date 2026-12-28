# syntax=docker/dockerfile:1.7
# FinTrack intelligence engine: private to the backend network, stateless, no database access.
FROM python:3.13-slim-bookworm AS build
WORKDIR /build
COPY apps/intelligence/requirements.txt .
RUN pip install --no-cache-dir --require-hashes --only-binary :all: --prefix /install -r requirements.txt

FROM python:3.13-slim-bookworm AS runtime
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* \
 && pip uninstall -y pip
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="fintrack-intelligence" \
      org.opencontainers.image.description="FinTrack finance intelligence engine" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 FINTRACK_VERSION=$VERSION
WORKDIR /app
COPY --from=build /install /usr/local
COPY apps/intelligence/fintrack_intelligence ./fintrack_intelligence
USER 1000:1000
EXPOSE 8000
CMD ["uvicorn", "fintrack_intelligence.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
