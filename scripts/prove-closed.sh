#!/usr/bin/env bash
set -euo pipefail

# Verifies that routes which must remain closed on public Grafana, Argo CD, and optional storefront
# hosts refuse unauthenticated traffic (HTTP 401/403/404/405). Exits non-zero if any closed route
# answers with 2xx/3xx or fails to return a closed status.
#
# Usage:
#   GRAFANA_URL=https://grafana.demo.example \
#   ARGOCD_URL=https://argocd.demo.example \
#   ./scripts/prove-closed.sh
#
# Optional:
#   SHOP_PUBLIC_URL=https://shop.demo.example  (also checks /metrics is closed on public shop host)

: "${GRAFANA_URL:?Set GRAFANA_URL (for example https://grafana.demo.example)}"
: "${ARGOCD_URL:?Set ARGOCD_URL (for example https://argocd.demo.example)}"

GRAFANA_URL="${GRAFANA_URL%/}"
ARGOCD_URL="${ARGOCD_URL%/}"
SHOP_PUBLIC_URL="${SHOP_PUBLIC_URL:-}"
SHOP_PUBLIC_URL="${SHOP_PUBLIC_URL%/}"

failed=0
checked=0

expect_closed() {
  local label="$1"
  local method="$2"
  local url="$3"
  local extra_header="${4:-}"
  local body="${5:-}"
  local code

  checked=$((checked + 1))
  local curl_args=(-sS -o /dev/null -w '%{http_code}' --max-time 5 -X "$method")
  if [[ -n "$extra_header" ]]; then
    curl_args+=(-H "$extra_header")
  fi
  if [[ -n "$body" ]]; then
    curl_args+=(--data "$body")
  fi

  if ! code="$(curl "${curl_args[@]}" "$url")"; then
    echo "FAIL [${label}]: curl transport error for ${method} ${url}" >&2
    failed=1
    return
  fi

  case "$code" in
    401|403|404|405)
      echo "OK   [${label}]: ${method} ${url} -> ${code}"
      ;;
    *)
      echo "FAIL [${label}]: ${method} ${url} answered HTTP ${code} (expected 401/403/404/405)" >&2
      failed=1
      ;;
  esac
}

# Grafana routes that must stay closed
expect_closed "grafana-login" GET "${GRAFANA_URL}/login"
expect_closed "grafana-explore" GET "${GRAFANA_URL}/explore"
expect_closed "grafana-ds-query" POST "${GRAFANA_URL}/api/ds/query" "Content-Type: application/json" '{"queries":[]}'
expect_closed "grafana-datasources" GET "${GRAFANA_URL}/api/datasources"
expect_closed "grafana-dashboard-api" GET "${GRAFANA_URL}/api/dashboards/uid/brightwave-shop"
expect_closed "grafana-admin" GET "${GRAFANA_URL}/api/admin/settings"
expect_closed "grafana-users" GET "${GRAFANA_URL}/api/users"
expect_closed "grafana-metrics" GET "${GRAFANA_URL}/metrics"

# Argo CD routes that must stay closed
expect_closed "argocd-refresh-normal" GET "${ARGOCD_URL}/api/v1/applications/storefront?refresh=normal"
expect_closed "argocd-refresh-hard" GET "${ARGOCD_URL}/api/v1/applications/storefront?refresh=hard"
expect_closed "argocd-logs" GET "${ARGOCD_URL}/api/v1/applications/storefront/logs"
expect_closed "argocd-sync-post" POST "${ARGOCD_URL}/api/v1/applications/storefront/sync" "Content-Type: application/json" '{}'
expect_closed "argocd-delete-app" DELETE "${ARGOCD_URL}/api/v1/applications/storefront"
expect_closed "argocd-projects" GET "${ARGOCD_URL}/api/v1/projects"
expect_closed "argocd-repositories" GET "${ARGOCD_URL}/api/v1/repositories"
expect_closed "argocd-cluster-create" POST "${ARGOCD_URL}/api/v1/clusters" "Content-Type: application/json" '{}'
expect_closed "argocd-cluster-one" GET "${ARGOCD_URL}/api/v1/clusters/https%3A%2F%2Fkubernetes.default.svc"
expect_closed "argocd-account" GET "${ARGOCD_URL}/api/v1/account"
expect_closed "argocd-stream" GET "${ARGOCD_URL}/api/v1/stream/applications"
expect_closed "argocd-swagger" GET "${ARGOCD_URL}/swagger-ui"
expect_closed "argocd-unknown-app" GET "${ARGOCD_URL}/api/v1/applications/other-app"

if [[ -n "$SHOP_PUBLIC_URL" ]]; then
  expect_closed "shop-public-metrics" GET "${SHOP_PUBLIC_URL}/metrics"
fi

if [[ "$failed" -ne 0 ]]; then
  echo "FAILED: one or more routes that must be closed answered unexpectedly." >&2
  exit 1
fi

echo "PASS: all ${checked} closed routes refused traffic."
