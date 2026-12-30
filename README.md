# shop-deploy

Kubernetes manifests for the Brightwave demo shop, its return-policy agents, and its isolated monitoring and deployment tools:

- `apps/{storefront,checkout-api,notifications-api}/` — The three shop Deployments and Services in `shop-live`, reconciled solely by Argo CD from this repository.
- `apps/{order-support,returns-policy,orders-mcp}/` — The two return-policy agent Deployments (`orblane.dev/agent`) and the read-only MCP server (`orblane.dev/kind: mcp_server`) in `shop-live`, also reconciled solely by Argo CD.
- `automation/` — Scheduled `traffic-generator`, `canary-probe`, and `agent-questions` CronJobs in `shop-release`, applied outside Argo CD.
- `monitoring/` — Dedicated shop-only Prometheus (`3.17.0`, private) and Grafana (`13.4.1`, externally shared single dashboard). Agent traces target an optional private OTLP receiver (`otel-collector.monitoring.svc.cluster.local:4318`) deployed separately when trace collection is enabled.
- `argocd/` — Dedicated non-HA Argo CD (`3.6.7`, anonymous read-only `role:visitor` for the six applications in `apps/` only).
- `namespaces.yaml`, `rbac.yaml`, `network-policies.yaml` — Restricted Pod Security namespaces, zero-privilege workload ServiceAccounts, and default-deny NetworkPolicies.

## Deployment ownership and cluster identity

- **Single deployment writer:** Argo CD in namespace `argocd` is the sole writer of the six Deployments and Services under `apps/`. Do not run `kubectl apply -f apps/` directly.
- **Private cluster overlay:** This public repository intentionally omits the real cluster `kube-system` UID, cluster API IP, ingress hostnames, TLS secrets, optional model API key (`shop-live/shop-agents-model-key`), and Grafana/Argo CD secrets. The cluster installer writes those into a private local overlay outside this repository.
- **Image digests:** Every container image is pinned by immutable `sha256` digest; images built from `orblane-demo` repositories carry their source commit SHA as a trailing comment. Both agents default to `MODEL_MODE=recorded` with no external API calls or secrets required.

## Install on k3s

Needs k3s with its bundled Traefik and metrics-server. Copy the files under `install/` into your
private overlay and fill them in first.

1. `kubectl apply -f install/traefik-client-address.example.yaml`
2. `kubectl apply -f namespaces.yaml -f rbac.yaml -f network-policies.yaml`
3. `kubectl apply -f monitoring/rbac.yaml -f argocd/rbac.yaml`
4. Apply your copy of `install/api-server-egress.example.yaml` with the API server address.
5. Create the Secrets from files, without a trailing newline:

   | Namespace | Secret | Keys |
   | --- | --- | --- |
   | `monitoring` | `grafana-admin` | `admin-user`, `admin-password`, `public-token` (32 hex characters, the `<uid>` of the public address) |
   | `monitoring` | `grafana-public-tls` | TLS certificate and key |
   | `argocd` | `argocd-secret`, labelled `app.kubernetes.io/part-of=argocd` | `server.secretkey` |
   | `argocd` | `argocd-public-tls` | TLS certificate and key |

6. `kubectl apply -f argocd/crds.yaml` and
   `kubectl wait --for=condition=established crd/applications.argoproj.io crd/appprojects.argoproj.io`
7. `kubectl apply -f monitoring/ -f argocd/`, with your host names in the two `ingress.yaml` files.
8. Wait until the shop answers, then start the scheduled jobs; applied earlier, they run against
   nothing and are recorded as failed:

   ```bash
   kubectl wait -n argocd applications --all --for=jsonpath='{.status.sync.status}'=Synced --timeout=10m
   kubectl wait -n shop-live deployment --all --for=condition=Available --timeout=10m
   kubectl apply -f automation/
   ```
9. The dashboard shares itself each time Grafana starts, at
   `https://<grafana host>/public-dashboards/<public-token>`.

The public Argo CD pages do not offer live updates or commit details: those calls stay closed, so
reload to see a change.

## Validate locally

```bash
node scripts/validate.mjs
```

## Public ingress allowlist

All other paths and HTTP methods are blocked at Traefik (`404`) and verified by `./scripts/prove-closed.sh`.

| Tool | Method | Allowed route | Reason |
| --- | --- | --- | --- |
| Grafana | `GET` | `/public-dashboards/*` | Serves the externally shared Brightwave dashboard page |
| Grafana | `GET` | `/public/build/*`, `/public/img/*`, `/public/fonts/*`, `/public/plugins/prometheus/module.js` | Static UI bundles, icons, and fonts required to render the shared view |
| Grafana | `GET` | `/api/public/dashboards/<uid>`, `/api/public/dashboards/<uid>/annotations` | Loads the shared dashboard definition without login |
| Grafana | `POST` | `/api/public/dashboards/<uid>/panels/<id>/query` | Runs only the fixed saved PromQL query for panel `<id>` |
| Argo CD | `GET` | `/`, `/favicon.ico`, `/manifest.json`, `/assets/*`, `/extensions.js`, the hashed UI bundles (`/<name>.<20 hex>[.chunk].js`), `/applications`, `/applications/{storefront,checkout-api,notifications-api,order-support,returns-policy,orders-mcp}` | Renders the read-only Argo CD UI for the six shop and agent applications |
| Argo CD | `GET` | `/api/v1/settings`, `/api/version`, `/api/v1/session/userinfo` | Read-only UI bootstrap metadata required by Argo CD web assets |
| Argo CD | `GET` | `/api/v1/clusters` | Names the destination on each tile: the one in-cluster entry, without credentials, with the Kubernetes version and the installed API kinds |
| Argo CD | `GET` | `/api/v1/applications`, `/api/v1/applications/{storefront,checkout-api,notifications-api,order-support,returns-policy,orders-mcp}{,/resource-tree,/events,/managed-resources,/syncwindows}` (without `?refresh=`) | Displays sync state, health, resource tree, and history for the six apps while blocking refresh triggers |

Closed routes verified by `./scripts/prove-closed.sh`: Grafana `/login`, `/explore`, `/api/ds/query`, `/api/datasources`, `/api/dashboards/*`, `/api/admin/*`, `/api/users`, `/metrics`; Argo CD `?refresh=normal|hard`, `/logs`, `/sync`, `DELETE`, `/api/v1/projects`, `/api/v1/repositories`, one cluster or a new one under `/api/v1/clusters`, `/api/v1/account`, `/api/v1/stream/*`, `/swagger-ui`, and unknown app names.

## Resource budget (requests and limits)

| Group / Workload | CPU Request | CPU Limit | Memory Request | Memory Limit |
| --- | ---: | ---: | ---: | ---: |
| `storefront` (`shop-live`) | 25m | 100m | 64 MiB | 128 MiB |
| `checkout-api` (`shop-live`) | 25m | 100m | 32 MiB | 64 MiB |
| `notifications-api` (`shop-live`) | 25m | 100m | 64 MiB | 128 MiB |
| `traffic-generator` (`shop-release`, CronJob) | 10m | 50m | 32 MiB | 64 MiB |
| `canary-probe` (`shop-release`, CronJob) | 10m | 50m | 32 MiB | 64 MiB |
| **Subtotal — base shop workloads** *(included in base cluster budget below)* | **95m** | **400m** | **224 MiB** | **448 MiB** |
| `order-support` (`shop-live`) | 25m | 100m | 32 MiB | 64 MiB |
| `returns-policy` (`shop-live`) | 25m | 100m | 32 MiB | 64 MiB |
| `orders-mcp` (`shop-live`) | 15m | 50m | 16 MiB | 32 MiB |
| `agent-questions` (`shop-release`, CronJob) | 10m | 50m | 16 MiB | 32 MiB |
| **Subtotal — shop agents + questions** | **75m** | **300m** | **96 MiB** | **192 MiB** |
| `prometheus` (`monitoring`) | 100m | 250m | 256 MiB | 512 MiB |
| `grafana` (`monitoring`) | 100m | 250m | 256 MiB | 512 MiB |
| `argocd-server` (`argocd`) | 100m | 200m | 192 MiB | 384 MiB |
| `argocd-application-controller` (`argocd`) | 150m | 300m | 320 MiB | 640 MiB |
| `argocd-repo-server` (`argocd`) | 100m | 200m | 192 MiB | 384 MiB |
| `argocd-redis` (`argocd`) | 25m | 50m | 64 MiB | 128 MiB |
| **Subtotal — monitoring + Argo CD** | **575m** | **1,250m (1.25 vCPU)** | **1,280 MiB (1.25 GiB)** | **2,560 MiB (2.50 GiB)** |
| **Total declared in `shop-deploy` (15 workloads)** | **745m** | **1,950m (1.95 vCPU)** | **1,600 MiB (1.56 GiB)** | **3,200 MiB (3.13 GiB)** |
| Base cluster budget (k3s, PostgreSQL, Orblane server, 4 connectors, base shop) | — | 5.25 vCPU | — | 8.50 GiB (8,704 MiB) |
| **Cluster steady total (base + agents + monitoring + Argo CD)** | — | **6.80 vCPU** | — | **11.19 GiB (11,456 MiB)** |

## Serialized nightly rebuild (fits within 14.9 GiB)

Running every nightly rebuild step concurrently peaks near 15.0 GiB and exceeds a 14.9 GiB host. Run the nightly replacement strictly one step after another so peak memory stays below 13.0 GiB:

1. **Pause scheduled load:** suspend the three CronJobs in `shop-release` (`traffic-generator`, `canary-probe`, `agent-questions`).
2. **Scale down optional demo viewers temporarily (optional extra headroom):** scale `grafana` and `argocd-server` to `0` while rebuilding the database/core, or avoid running two parallel restores.
3. **Database snapshot / reset:** run PostgreSQL maintenance/reset alone (no concurrent Helm upgrades or container builds), wait for completion.
4. **Upgrade Orblane server:** run `helm upgrade` for `orblane` alone (`--wait`), then confirm `/readyz`.
5. **Roll connectors one by one:** upgrade `k8s`, `github`, `http-checks`, and `feeds` connectors sequentially (`--wait` each) rather than in parallel.
6. **Reconcile monitoring and Argo CD:** bring `prometheus`, `grafana`, and `argocd` up sequentially, and verify Argo CD reports all six applications in `apps/` `Synced`/`Healthy`.
7. **Resume load and verify:** un-suspend `traffic-generator`, `canary-probe`, and `agent-questions`, then run `./scripts/prove-closed.sh`.
