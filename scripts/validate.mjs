import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const allowPlaceholders = process.argv.includes("--allow-placeholders");
const errors = [];

const filesListPath = join(root, "FILES.txt");
const trackedFiles = existsSync(filesListPath)
  ? readFileSync(filesListPath, "utf8")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
  : null;

function listYamlInPrefix(prefix) {
  if (trackedFiles) {
    return trackedFiles.filter(
      (rel) => rel.startsWith(`${prefix}/`) && /\.ya?ml$/u.test(rel),
    );
  }
  const dir = join(root, prefix);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/u.test(f))
    .map((f) => `${prefix}/${f}`);
}

const splitDocs = (text) =>
  text
    .split(/^---\s*$/mu)
    .map((doc) => doc.trim())
    .filter((doc) => doc.length > 0 && !doc.split("\n").every((l) => l.trim() === "" || l.trim().startsWith("#")));

const DIGEST_RE = /^[a-z0-9./:_-]+@sha256:([0-9a-f]{64})$/u;
const PLACEHOLDER_RE = /@sha256:REPLACE_WITH_[A-Z0-9_]+_DIGEST_BEFORE_PUBLISH$/u;
const COMMIT_COMMENT_RE = /^#\s*commit\s+[0-9a-f]{40}$/u;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;

const EXPECTED_APPS = {
  storefront: { appPort: "8080", metricsPort: "9080", serviceLabel: "storefront" },
  "checkout-api": { appPort: "8081", metricsPort: "9081", serviceLabel: "checkout-api" },
  "notifications-api": { appPort: "8082", metricsPort: "9082", serviceLabel: "notifications-api" },
  "order-support": {
    appPort: "8092",
    metricsPort: "9092",
    agentAnnotation: "agent:order-support",
    repoAnnotation: "github.com/orblane-demo/shop-agents",
  },
  "returns-policy": {
    appPort: "8091",
    metricsPort: "9091",
    agentAnnotation: "agent:returns-policy",
    repoAnnotation: "github.com/orblane-demo/shop-agents",
  },
  "orders-mcp": {
    appPort: "8090",
    metricsPort: "9090",
    kindAnnotation: "mcp_server",
    repoAnnotation: "github.com/orblane-demo/shop-agents",
  },
};
const EXPECTED_AUTOMATION = new Set([
  "CronJob/traffic-generator",
  "CronJob/canary-probe",
  "CronJob/agent-questions",
]);
const EXPECTED_MONITORING = new Set(["Deployment/prometheus", "Deployment/grafana"]);
const EXPECTED_ARGOCD_WORKLOADS = new Set([
  "Deployment/argocd-redis",
  "Deployment/argocd-repo-server",
  "Deployment/argocd-application-controller",
  "Deployment/argocd-server",
]);

function extractContainers(doc) {
  const lines = doc.split(/\r?\n/u);
  const containers = [];
  for (let i = 0; i < lines.length; i += 1) {
    const header = /^(\s+)(?:initContainers|containers):\s*$/u.exec(lines[i]);
    if (!header) continue;
    const baseIndent = header[1].length;
    let current = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (line.trim() === "" || line.trim().startsWith("#")) continue;
      const indent = line.match(/^ */u)[0].length;
      if (indent <= baseIndent) break;
      const itemStart = new RegExp(`^ {${baseIndent + 2}}-\\s+`, "u").test(line);
      if (itemStart) {
        if (current) containers.push(current.join("\n"));
        current = [line];
      } else if (current) {
        current.push(line);
      }
    }
    if (current) containers.push(current.join("\n"));
  }
  return containers;
}

function checkWorkloadDoc(file, doc, kind, name) {
  const podPatterns = [
    [/^\s+serviceAccountName:\s*\S+/mu, "serviceAccountName"],
    [/^\s+runAsNonRoot:\s*true\b/mu, "runAsNonRoot: true"],
    [/^\s+runAsUser:\s*[1-9]\d*\b/mu, "non-zero runAsUser"],
    [/^\s+type:\s*RuntimeDefault\b/mu, "seccompProfile.type: RuntimeDefault"],
  ];
  for (const [re, label] of podPatterns) {
    if (!re.test(doc)) errors.push(`${file} (${name}): missing pod security setting (${label})`);
  }
  if (/^\s+privileged:\s*true\b/mu.test(doc) || /^\s+runAsUser:\s*0\b/mu.test(doc)) {
    errors.push(`${file} (${name}): privileged or root container is forbidden`);
  }

  const containers = extractContainers(doc);
  if (containers.length === 0) {
    errors.push(`${file} (${name}): no containers found`);
  }
  for (const [cIdx, block] of containers.entries()) {
    const cName = /-\s+name:\s*(\S+)/u.exec(block)?.[1] ?? `container#${cIdx}`;
    const imgMatch = /^\s+image:\s*(\S+)(?:\s+(#.*))?$/mu.exec(block);
    const img = imgMatch?.[1];
    const comment = imgMatch?.[2]?.trim();
    if (!img) {
      errors.push(`${file} (${name}/${cName}): missing container image`);
    } else if (PLACEHOLDER_RE.test(img)) {
      if (!allowPlaceholders) {
        errors.push(`${file} (${name}/${cName}): placeholder digest must be replaced before publishing (${img})`);
      }
    } else {
      const m = DIGEST_RE.exec(img);
      if (!m) {
        errors.push(`${file} (${name}/${cName}): image must be pinned by real 64-hex sha256 digest (got ${img})`);
      } else if (/^([0-9a-f])\1{63}$/u.test(m[1])) {
        errors.push(`${file} (${name}/${cName}): repeated-digit placeholder digest is not allowed (${img})`);
      }
      if (comment && !COMMIT_COMMENT_RE.test(comment)) {
        errors.push(`${file} (${name}/${cName}): unexpected trailing image comment (${comment})`);
      }
    }
    for (const [re, label] of [
      [/^\s+allowPrivilegeEscalation:\s*false\b/mu, "allowPrivilegeEscalation: false"],
      [/^\s+readOnlyRootFilesystem:\s*true\b/mu, "readOnlyRootFilesystem: true"],
      [/^\s+drop:\s*\["ALL"\]/mu, 'capabilities.drop: ["ALL"]'],
    ]) {
      if (!re.test(block)) {
        errors.push(`${file} (${name}/${cName}): missing container security setting (${label})`);
      }
    }
  }
}

// 1. Ensure legacy manifests/ is never published (checked against FILES.txt locally, or filesystem when published).
if (trackedFiles) {
  for (const rel of trackedFiles) {
    if (!existsSync(join(root, rel))) {
      errors.push(`FILES.txt: listed file does not exist (${rel})`);
    }
    if (rel === "FILES.txt" || rel.startsWith("manifests/")) {
      errors.push(`FILES.txt: forbidden entry (${rel})`);
    }
  }
} else if (existsSync(join(root, "manifests"))) {
  errors.push("manifests/: legacy directory must not exist; use apps/<service>/ and automation/");
}

// 2. Check all six Argo CD–managed applications under apps/<name>/.
for (const [svc, spec] of Object.entries(EXPECTED_APPS)) {
  const files = listYamlInPrefix(`apps/${svc}`);
  if (files.length === 0) {
    errors.push(`apps/${svc}: missing application manifests`);
    continue;
  }
  let sawDeployment = false;
  let sawService = false;
  for (const rel of files) {
    for (const [idx, doc] of splitDocs(readFileSync(join(root, rel), "utf8")).entries()) {
      const kind = /^kind:\s*(\S+)/mu.exec(doc)?.[1];
      const name = /^  name:\s*(\S+)/mu.exec(doc)?.[1] ?? `doc#${idx}`;
      if (kind !== "Deployment" && kind !== "Service") {
        errors.push(`${rel} (${name}): only Deployment and Service are allowed in apps/${svc}`);
        continue;
      }
      if (name !== svc) {
        errors.push(`${rel} (${name}): resource name must match directory name ${svc}`);
      }
      if (kind === "Deployment") {
        sawDeployment = true;
        checkWorkloadDoc(rel, doc, kind, name);
        if (spec.serviceLabel && !new RegExp(`^\\s+orblane\\.dev/service:\\s*${spec.serviceLabel}\\b`, "mu").test(doc)) {
          errors.push(`${rel} (${name}): Deployment must declare orblane.dev/service: ${spec.serviceLabel}`);
        }
        if (spec.agentAnnotation && !new RegExp(`^\\s+orblane\\.dev/agent:\\s*${spec.agentAnnotation}\\b`, "mu").test(doc)) {
          errors.push(`${rel} (${name}): Deployment must declare orblane.dev/agent: ${spec.agentAnnotation}`);
        }
        if (spec.kindAnnotation && !new RegExp(`^\\s+orblane\\.dev/kind:\\s*${spec.kindAnnotation}\\b`, "mu").test(doc)) {
          errors.push(`${rel} (${name}): Deployment must declare orblane.dev/kind: ${spec.kindAnnotation}`);
        }
        if (spec.repoAnnotation && !new RegExp(`^\\s+orblane\\.dev/repository:\\s*${spec.repoAnnotation}\\b`, "mu").test(doc)) {
          errors.push(`${rel} (${name}): Deployment must declare orblane.dev/repository: ${spec.repoAnnotation}`);
        }
        if (!new RegExp(`containerPort:\\s*${spec.metricsPort}\\b`, "mu").test(doc)) {
          errors.push(`${rel} (${name}): Deployment must expose private metrics containerPort ${spec.metricsPort}`);
        }
      }
      if (kind === "Service") {
        sawService = true;
        if (new RegExp(`\\b${spec.metricsPort}\\b`, "u").test(doc)) {
          errors.push(`${rel} (${name}): Service must NOT expose private metrics port ${spec.metricsPort}`);
        }
      }
    }
  }
  if (!sawDeployment) errors.push(`apps/${svc}: missing Deployment`);
  if (!sawService) errors.push(`apps/${svc}: missing Service`);
}

// 3. Check automation CronJobs (outside Argo CD).
const foundAutomation = new Set();
for (const rel of listYamlInPrefix("automation")) {
  for (const [idx, doc] of splitDocs(readFileSync(join(root, rel), "utf8")).entries()) {
    const kind = /^kind:\s*(\S+)/mu.exec(doc)?.[1];
    const name = /^  name:\s*(\S+)/mu.exec(doc)?.[1] ?? `doc#${idx}`;
    if (kind !== "CronJob") {
      errors.push(`${rel} (${name}): unexpected kind ${kind} in automation/`);
      continue;
    }
    foundAutomation.add(`${kind}/${name}`);
    checkWorkloadDoc(rel, doc, kind, name);
    const jtMeta = /jobTemplate:\r?\n([\s\S]*?)^\s+spec:/mu.exec(doc)?.[1] ?? "";
    if (!new RegExp(`^\\s+app\\.kubernetes\\.io/name:\\s*${name}\\b`, "mu").test(jtMeta)) {
      errors.push(`${rel} (${name}): CronJob jobTemplate.metadata.labels must set app.kubernetes.io/name: ${name}`);
    }
  }
}
for (const expected of EXPECTED_AUTOMATION) {
  if (!foundAutomation.has(expected)) errors.push(`automation/: missing ${expected}`);
}

// 4. Check monitoring/ (Prometheus + Grafana security settings and workloads).
const foundMonitoring = new Set();
let monitoringText = "";
for (const rel of listYamlInPrefix("monitoring")) {
  const raw = readFileSync(join(root, rel), "utf8");
  monitoringText += `\n${raw}`;
  for (const [idx, doc] of splitDocs(raw).entries()) {
    const kind = /^kind:\s*(\S+)/mu.exec(doc)?.[1];
    const name = /^  name:\s*(\S+)/mu.exec(doc)?.[1] ?? `doc#${idx}`;
    if (kind === "Deployment") {
      foundMonitoring.add(`${kind}/${name}`);
      checkWorkloadDoc(rel, doc, kind, name);
    }
  }
}
for (const expected of EXPECTED_MONITORING) {
  if (!foundMonitoring.has(expected)) errors.push(`monitoring/: missing ${expected}`);
}
for (const [re, label] of [
  [/\[auth\.anonymous\][\s\S]*?enabled\s*=\s*false/u, "Grafana [auth.anonymous] enabled = false"],
  [/\[explore\][\s\S]*?enabled\s*=\s*false/u, "Grafana [explore] enabled = false"],
  [/allow_sign_up\s*=\s*false/u, "Grafana allow_sign_up = false"],
  [/viewers_can_edit\s*=\s*false/u, "Grafana viewers_can_edit = false"],
  [/\[public_dashboards\][\s\S]*?enabled\s*=\s*true/u, "Grafana [public_dashboards] enabled = true"],
  [/--query\.timeout=5s/u, "Prometheus --query.timeout=5s"],
  [/--query\.max-concurrency=4/u, "Prometheus --query.max-concurrency=4"],
  [/--storage\.tsdb\.retention\.time=7d/u, "Prometheus --storage.tsdb.retention.time=7d"],
]) {
  if (!re.test(monitoringText)) errors.push(`monitoring/: missing required setting (${label})`);
}

// 5. Check argocd/ (settings, strict RBAC, exact 6 Applications, workloads).
const foundArgoWorkloads = new Set();
const foundArgoApps = new Set();
let argoConfigText = "";
for (const rel of listYamlInPrefix("argocd")) {
  const raw = readFileSync(join(root, rel), "utf8");
  if (rel === "argocd/config.yaml") argoConfigText = raw;
  for (const [idx, doc] of splitDocs(raw).entries()) {
    const kind = /^kind:\s*(\S+)/mu.exec(doc)?.[1];
    const name = /^  name:\s*(\S+)/mu.exec(doc)?.[1] ?? `doc#${idx}`;
    if (kind === "Deployment") {
      foundArgoWorkloads.add(`${kind}/${name}`);
      checkWorkloadDoc(rel, doc, kind, name);
    }
    if (kind === "Application") {
      foundArgoApps.add(name);
    }
  }
}
for (const expected of EXPECTED_ARGOCD_WORKLOADS) {
  if (!foundArgoWorkloads.has(expected)) errors.push(`argocd/: missing ${expected}`);
}
for (const svc of Object.keys(EXPECTED_APPS)) {
  if (!foundArgoApps.has(svc)) errors.push(`argocd/: missing Application ${svc}`);
}
if (foundArgoApps.size !== Object.keys(EXPECTED_APPS).length) {
  errors.push(`argocd/: expected exactly ${Object.keys(EXPECTED_APPS).length} Applications, found ${foundArgoApps.size}`);
}
for (const [re, label] of [
  [/users\.anonymous\.enabled:\s*"true"/u, 'argocd-cm users.anonymous.enabled: "true"'],
  [/admin\.enabled:\s*"false"/u, 'argocd-cm admin.enabled: "false"'],
  [/exec\.enabled:\s*"false"/u, 'argocd-cm exec.enabled: "false"'],
  [/policy\.default:\s*role:visitor/u, "argocd-rbac-cm policy.default: role:visitor"],
  [/policy\.matchMode:\s*glob/u, "argocd-rbac-cm policy.matchMode: glob"],
  [/p,\s*role:visitor,\s*applications,\s*get,\s*shop\/storefront,\s*allow/u, "visitor get shop/storefront"],
  [/p,\s*role:visitor,\s*applications,\s*get,\s*shop\/checkout-api,\s*allow/u, "visitor get shop/checkout-api"],
  [/p,\s*role:visitor,\s*applications,\s*get,\s*shop\/notifications-api,\s*allow/u, "visitor get shop/notifications-api"],
  [/p,\s*role:visitor,\s*applications,\s*get,\s*shop\/order-support,\s*allow/u, "visitor get shop/order-support"],
  [/p,\s*role:visitor,\s*applications,\s*get,\s*shop\/returns-policy,\s*allow/u, "visitor get shop/returns-policy"],
  [/p,\s*role:visitor,\s*applications,\s*get,\s*shop\/orders-mcp,\s*allow/u, "visitor get shop/orders-mcp"],
]) {
  if (!re.test(argoConfigText)) errors.push(`argocd/config.yaml: missing required setting (${label})`);
}
if (/role:readonly/u.test(argoConfigText)) {
  errors.push("argocd/config.yaml: role:readonly is forbidden");
}
const policyCsv = /policy\.csv:\s*\|\r?\n([\s\S]*)$/u.exec(argoConfigText)?.[1] ?? "";
if (/\b(?:logs|exec|sync|delete|create|update|override|action)\b/u.test(policyCsv)) {
  errors.push("argocd/config.yaml: policy.csv must not grant logs, exec, sync, or write actions");
}

// 6. Namespaces, base RBAC, and NetworkPolicies.
for (const [idx, doc] of splitDocs(readFileSync(join(root, "namespaces.yaml"), "utf8")).entries()) {
  if (!/pod-security\.kubernetes\.io\/enforce:\s*restricted\b/u.test(doc)) {
    errors.push(`namespaces.yaml (doc#${idx}): missing pod-security.kubernetes.io/enforce: restricted`);
  }
}

for (const [idx, doc] of splitDocs(readFileSync(join(root, "rbac.yaml"), "utf8")).entries()) {
  const kind = /^kind:\s*(\S+)/mu.exec(doc)?.[1];
  if (kind !== "ServiceAccount") {
    errors.push(`rbac.yaml (doc#${idx}): unexpected kind ${kind} (no Roles or RoleBindings allowed)`);
  }
  if (!/^automountServiceAccountToken:\s*false\b/mu.test(doc)) {
    errors.push(`rbac.yaml (doc#${idx}): ServiceAccount must set automountServiceAccountToken: false`);
  }
}

const defaultDenyNamespaces = new Set();
for (const doc of splitDocs(readFileSync(join(root, "network-policies.yaml"), "utf8"))) {
  const kind = /^kind:\s*(\S+)/mu.exec(doc)?.[1];
  const name = /^  name:\s*(\S+)/mu.exec(doc)?.[1];
  const ns = /^  namespace:\s*(\S+)/mu.exec(doc)?.[1];
  if (
    kind === "NetworkPolicy" &&
    name === "default-deny-all" &&
    ns &&
    /^\s+podSelector:\s*\{\}/mu.test(doc) &&
    /policyTypes:\s*\[\s*"Ingress"\s*,\s*"Egress"\s*\]/u.test(doc)
  ) {
    defaultDenyNamespaces.add(ns);
  }
}
for (const requiredNs of ["shop-live", "shop-release", "monitoring", "argocd", "orblane-db"]) {
  if (!defaultDenyNamespaces.has(requiredNs)) {
    errors.push(`network-policies.yaml: missing default-deny-all (Ingress + Egress) policy for namespace ${requiredNs}`);
  }
}

// 7. Public .orblane/environments.yaml must NOT carry real cluster identity (belongs in private overlay).
const envDoc = readFileSync(join(root, ".orblane/environments.yaml"), "utf8");
if (UUID_RE.test(envDoc) || /KUBE_SYSTEM_UID_AT_INSTALL/u.test(envDoc)) {
  errors.push(".orblane/environments.yaml: real cluster UID belongs in the private install overlay, not this public repo");
}
if (!/^\s+path:\s*apps\s*$/mu.test(envDoc)) {
  errors.push(".orblane/environments.yaml: repository environments.production.path must be apps");
}

// 8. Faults that only a real k3s cluster showed; one check for each kind.
const text = (rel) => readFileSync(join(root, rel), "utf8").replace(/\r\n/gu, "\n");
const need = (rel, ok, label) => {
  if (!ok) errors.push(`${rel}: ${label}`);
};
const prometheus = text("monitoring/prometheus.yaml");
need("monitoring/prometheus.yaml", !/"--[\w.-]+=(?:true|false)"/u.test(prometheus), "Prometheus refuses a value on a boolean flag");
need("monitoring/prometheus.yaml", /or 0 \* sum by/u.test(prometheus), "the error ratio must be 0, not absent, without errors");

const install = text("argocd/install.yaml");
need("argocd/install.yaml", !install.includes('"--disable-tls"') || install.includes('"--client-ca-path="'), "--disable-tls needs an empty --client-ca-path");
need("argocd/install.yaml", install.split("name: ARGOCD_GPG_ENABLED").length === 4, "all three Argo CD programs must switch GnuPG off on a read-only root");

const egress = text("install/api-server-egress.example.yaml");
for (const rel of ["monitoring/rbac.yaml", "argocd/rbac.yaml"]) {
  for (const doc of splitDocs(text(rel))) {
    if (/^kind:\s*ServiceAccount/mu.test(doc) && /^automountServiceAccountToken:\s*true/mu.test(doc)) {
      const name = /^  name:\s*(\S+)/mu.exec(doc)?.[1];
      need("install/api-server-egress.example.yaml", egress.includes(`app.kubernetes.io/name: ${name}\n`), `no egress to the API server for ${name}, which uses the API`);
    }
  }
}

const argoRoles = splitDocs(text("argocd/rbac.yaml"));
for (const role of ["argocd-server", "argocd-application-controller"]) {
  const doc = argoRoles.find((d) => /^kind:\s*Role$/mu.test(d) && new RegExp(`^  name: ${role}$`, "mu").test(d)) ?? "";
  need("argocd/rbac.yaml", /resources: \["configmaps", "secrets"\]\n\s+verbs: \["get", "list", "watch"\]/u.test(doc), `${role} must list its settings`);
}
need("argocd/rbac.yaml", /resources: \["appprojects"\]\n\s+verbs: \["create"\]/u.test(text("argocd/rbac.yaml")), "the server stops without create on appprojects");
need("argocd/cluster.yaml", /namespaces: shop-live/u.test(text("argocd/cluster.yaml")), "the in-cluster entry must be limited to shop-live");

const projects = splitDocs(text("argocd/project-and-apps.yaml"));
need("argocd/project-and-apps.yaml", projects.some((d) => /name: default\n/u.test(d) && /sourceRepos: \[\]/u.test(d) && /destinations: \[\]/u.test(d)), "the default project must exist and allow nothing");
for (const kind of ["ReplicaSet", "Pod"]) {
  need("argocd/project-and-apps.yaml", new RegExp(`kind: ${kind}$`, "mu").test(text("argocd/project-and-apps.yaml")), `the resource tree hides ${kind} without it`);
}
for (const kind of ["Application", "AppProject", "ApplicationSet"]) {
  need("argocd/crds.yaml", new RegExp(`kind: ${kind}$`, "mu").test(text("argocd/crds.yaml")), `no resource type for ${kind}`);
}

const argoRoutes = text("argocd/ingress.yaml");
need("argocd/ingress.yaml", argoRoutes.includes("!QueryRegexp(`refresh`, `.*`)") && !argoRoutes.includes("!Query(`refresh`)"), "refresh with any value must be refused");
need("argocd/ingress.yaml", argoRoutes.includes("/extensions.js") && argoRoutes.includes("(\\.chunk)?"), "the UI bundles at the root must be allowed");
const grafanaRoutes = text("monitoring/ingress.yaml");
need("monitoring/ingress.yaml", grafanaRoutes.includes("/public/plugins/prometheus/module.js"), "panels stay empty without the data source module");
need("monitoring/ingress.yaml", Number(/burst: (\d+)/u.exec(grafanaRoutes)?.[1]) >= 200, "one dashboard load exceeds a small burst");

need("argocd/config.yaml", /p, role:visitor, clusters, get, https:\/\/kubernetes\.default\.svc, allow/u.test(text("argocd/config.yaml")) && argoRoutes.includes("Path(`/api/v1/clusters`)"), "the tiles cannot name their destination");
need("argocd/ingress.yaml", argoRoutes.includes("|syncwindows"), "the application page reports failed data without sync windows");
need("README.md", /kubectl wait[^\n]*\n\s*kubectl wait[^\n]*\n\s*kubectl apply -f automation\//u.test(text("README.md")), "the jobs must be applied after the shop answers");

const grafana = text("monitoring/grafana.yaml");
need("monitoring/grafana.yaml", /preinstall_disabled = true/u.test(grafana), "Grafana must not download plugins at start");
need("monitoring/grafana.yaml", /postStart:[\s\S]*public-dashboards/u.test(grafana), "the public link is lost when Grafana restarts");
need("monitoring/grafana.yaml", /startupProbe:/u.test(grafana), "the first start outlasts the liveness probe");
need("install/traefik-client-address.example.yaml", /externalTrafficPolicy: Local/u.test(text("install/traefik-client-address.example.yaml")), "rate limits need the visitor's address");

if (errors.length > 0) {
  for (const err of errors) console.error(`ERROR: ${err}`);
  process.exit(1);
}
console.log(
  allowPlaceholders
    ? "All shop-deploy manifests passed structural, security, RBAC, and metadata checks (placeholders allowed)."
    : "All shop-deploy manifests passed digest, security, RBAC, network-policy, and metadata checks.",
);
