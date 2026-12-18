# falcone-workflow alpha installation (NON-PRODUCTION)

> **NOTICE: non-production alpha.** One replica of each process, no high availability,
> no dashboards or alerts, no chart (falcone-charts takes this over after the alpha), PostgreSQL
> provided by the administrator. Do not install in a production namespace. The worker presents one
> installation-wide service credential to Falcone (see `packages/worker/README.md`, NON-PRODUCTION LIMIT).

Pod Security `restricted`, non-root, read-only root filesystem and `RuntimeDefault` seccomp are not optional.
The render check refuses a rendered set that loses any of them.

## 1. Build and publish the images (administrator)

```sh
NODE_IMAGE=docker.io/library/node:22-bookworm-slim@sha256:<digest> \
  deploy/alpha/build.sh <registry>/<repository> <local-tag>
```

`build.sh` refuses a base image given by tag. The two images are `falcone-workflow-alpha-engine`
(engine, and the migration entry point `dist/alpha/migrate-cli.js`) and `falcone-workflow-alpha-worker`.
CI does not publish them. Push them and note each `repo@sha256:<digest>`; manifests accept digests only.

## 2. Objects the administrator supplies (never in this repository)

| Object | Keys | Used by |
|---|---|---|
| Secret (runtime DB) | `url` (`postgres://host:port/db`, no userinfo), `user`, `password` | engine, migration Job (`user` names the runtime role) |
| Secret (migration DB) | `url` (`postgres://migrator:...@host:port/db`) | migration Job only |
| Secret (dispatch) | one key holding the signed worker assertion | worker |
| Secret (invoke) | one key holding Falcone's signed service credential | worker |
| ConfigMap (engine) | `engine.json`, see below | engine |
| ConfigMap (worker) | `worker.json`, see below | worker |

The migration role and the runtime role must be distinct, unprivileged (no superuser, `BYPASSRLS`,
`CREATEROLE`, `CREATEDB`) and own/receive the grants described in `packages/engine/src/persistence/migrate.ts`.
The runtime image rejects every `FW_DB_MIGRATION_*` input; the migration Job is the only consumer of the
migration Secret, and the entry point exits non-zero when run as the runtime role.

`engine.json` (public keys and the one workspace scope only):
`{ "facadeIdentity": {issuer,audience,caller,keyId,verificationKey}, "workerIdentity": {...}, "workerScope": {tenantId,workspaceId}, "invokeRouteSecret": {name,key} }`
(Ed25519 SPKI PEM public keys; the two callers must differ).

`worker.json`: `{ "scope": {tenantId,workspaceId}, "engineOrigin": "http://fw-alpha-engine:8080", "falconeOrigin": "...",
"invokeRoute": {"schemaVersion":1,"invokeRouteSecret":{name,key}}, "serviceCredentialTrust": {issuer,audience,keyId,verificationKey} }`.
`invokeRouteSecret` must name the invoke Secret and key given to the render command.

The engine accepts worker assertions that live at most 60 seconds, and nothing in this repository signs
them: the administrator must keep the dispatch Secret refreshed.

## 3. Render (the install check) and apply

```sh
pnpm --filter @falcone-workflow/engine run build
node packages/engine/dist/alpha/render.js --namespace <ns> \
  --engine-image <repo>@sha256:<digest> --worker-image <repo>@sha256:<digest> \
  --runtime-db-secret <name> --migration-db-secret <name> --engine-configmap <name> --worker-configmap <name> \
  --dispatch-secret <name> --dispatch-secret-key <key> --invoke-secret <name> --invoke-secret-key <key> \
  --facade-namespace <ns> --facade-pod-name <app.kubernetes.io/name of Falcone's facade> \
  --falcone-namespace <ns> --falcone-pod-name <app.kubernetes.io/name of Falcone's invoke route> --falcone-port <port> \
  --database-cidr <ip/mask> --database-port 5432 > alpha.yaml
kubectl apply -f alpha.yaml      # Namespace is in every object; none is created here
kubectl -n <ns> wait --for=condition=complete job/fw-alpha-migrate
kubectl -n <ns> rollout status deploy/fw-alpha-engine deploy/fw-alpha-worker
```

The render refuses (exit 1, nothing printed): an image given by tag, a missing namespace or value, the
off-limits namespaces (`family-rentals-prod`, `musematic*`, `llmwiki*`, `default`, `kube-*`), a Secret object,
a literal secret-like env value, and any pod that is not restricted. Apply the migration Job first; delete a
finished `fw-alpha-migrate` Job before running it again (a second run changes nothing).

NetworkPolicy: default deny for every alpha pod. The engine admits Falcone's facade and the alpha worker
(the worker must poll the engine, so it is the only other admitted peer) and reaches PostgreSQL and DNS only.
The worker reaches the engine, Falcone's invoke route and DNS only.

## 4. Verify and roll back

Engine `/readyz` answers 200 only after a PostgreSQL round trip as the unprivileged runtime role on a migrated
schema; `/livez` does not depend on PostgreSQL. Then confirm Falcone's native adapter reaches the engine.

Rollback: send Falcone's cohort back to Temporal first, then `kubectl -n <ns> delete deploy,svc,job,networkpolicy,serviceaccount -l workflow.falcone.io/alpha=true`.
Keep or drop the database as the administrator decides.

## Tests

`pnpm run test` covers the render check, the migration entry point (idempotence, refusal as runtime role)
and readiness on PostgreSQL. `FW_ALPHA_INSTALL_TEST=1` enables the opt-in server-side dry-run against a cluster
(reported skipped, with its reason, otherwise). Image builds need a container engine and are not part of CI.
