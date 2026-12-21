# falcone-workflow alpha installation (NON-PRODUCTION)

> **NOTICE: non-production alpha.** One replica of each process, no high availability,
> no dashboards or alerts, no chart (falcone-charts takes this over after the alpha), PostgreSQL
> provided by the administrator. Do not install in a production namespace. The worker presents one
> installation-wide service credential to Falcone (see `packages/worker/README.md`, NON-PRODUCTION LIMIT).

Pod Security `restricted`, non-root, read-only root filesystem and `RuntimeDefault` seccomp are not optional.
The render check refuses a rendered set that loses any of them.

## 1. Release the images (administrator)

The `release-images` GitHub Actions workflow builds `deploy/alpha/Dockerfile.engine` and
`deploy/alpha/Dockerfile.worker` using one digest-pinned `node:22-bookworm-slim` base image.
It publishes public `docker.io/gntik/falcone-workflow-alpha-engine` (also contains the migration
entry point `dist/alpha/migrate-cli.js`) and `docker.io/gntik/falcone-workflow-alpha-worker`.

1. Configure repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` with permission to push
   to the `gntik` repositories (and create repositories if needed). Both are required even for a
   dry run; a missing secret fails before building and is named in the error.
2. Select **Actions → release-images → Run workflow**, select the release branch/ref and enter
   `version`, strictly `X.Y.Z` (no prefix, leading zeros or suffix). Leave `dry_run=true` (the default)
   to build both images without pushing, logging in to Docker or creating repositories.
3. Run again with `dry_run=false` to publish. For the first release, set
   `create_repositories=true` to create missing public Docker Hub repositories; its default is false.
   Alternatively push a strictly formatted tag such as `v0.1.0` to publish; repositories must
   already exist for tag-triggered releases. Any other tag fails validation before building.

Published tags are `X.Y.Z` and `sha-<first 12 characters of the commit SHA>` for both images.
Before any build or push, publishing checks both repositories are public and refuses if either tag
already exists for either image, including a re-run of the same version or commit. Registry errors
also stop publication. Releases are serialized; avoid concurrent manual pushes to these repositories.
A failure after the first image is published can leave a partial release; do not overwrite its tags.

A successful publication writes `release-images.json` as a downloadable `release-images` artifact
and includes its JSON in the job summary: `[{"image":"docker.io/gntik/falcone-workflow-alpha-engine",
"reference":"docker.io/gntik/falcone-workflow-alpha-engine@sha256:...","digest":"sha256:..."}, ...]`.
Use each `reference` for the alpha manifest, which accepts digests only. Check the digests with
`docker buildx imagetools inspect <image>:<version>` before deploying. Dry runs produce no release JSON
because they publish no registry digests.

For staging, the `staging-images` workflow (`.github/workflows/staging-images.yml`) runs on every push
to `main`. It builds both Dockerfiles with the same pinned base image and pushes
`ghcr.io/gntik-ai/falcone-workflow-alpha-engine` and `ghcr.io/gntik-ai/falcone-workflow-alpha-worker`
tagged `git-<first 12 characters of the commit SHA>`, using only `GITHUB_TOKEN` (no Docker Hub
secret) and labelled `org.opencontainers.image.source`. An existing `git-<sha>` tag is never
overwritten: nothing is pushed and its existing digest is reported. The run summary lists both
`image@sha256` references. If GHCR creates the packages private, the administrator makes them public once.

The manual alternative remains `NODE_IMAGE=docker.io/library/node:22-bookworm-slim@sha256:<digest>
deploy/alpha/build.sh <registry>/<repository> <local-tag>`; `build.sh` refuses an unpinned base image.
Push the resulting images manually and record their digest references.

## 2. Objects the administrator supplies (never in this repository)

| Object | Keys | Used by |
|---|---|---|
| Secret (runtime DB) | `url` (`postgres://host:port/db`, no userinfo), `user`, `password` | engine, migration Job (`user` names the runtime role) |
| Secret (migration DB) | `url` (`postgres://migrator:...@host:port/db`) | migration Job only |
| Secret (worker signing) | one key holding an Ed25519 PKCS8 PEM private key | worker |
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
"invokeRoute": {"schemaVersion":1,"invokeRouteSecret":{name,key}}, "serviceCredentialTrust": {issuer,audience,keyId,verificationKey},
"workerIdentity": {issuer,audience,caller,keyId,actorSubject} }`.
`invokeRouteSecret` must name the invoke Secret and key given to the render command.

The invoke credential may be a Keycloak service-account access token (RS256). Pin the realm key's
`kid` as `serviceCredentialTrust.keyId` and its RSA SPKI PEM public key as
`serviceCredentialTrust.verificationKey`, with the expected issuer and audience. RSA keys must be
at least 2048 bits and accept only RS256; Ed25519 SPKI keys continue to accept only EdDSA.
Renew the invoke credential by rewriting `FWA_INVOKE_SECRET_FILE`; the worker re-reads that file
on every task. This installation-wide credential remains limited to non-production alpha use.

The worker loads its private key from `FWA_WORKER_SIGNING_KEY_FILE` before listening and signs a fresh
60-second assertion for each engine call. Missing, unreadable or invalid keys prevent startup. Restart
both hosts to change assertion signing keys; their rotation without restart is unsupported. Match workerIdentity issuer,
audience, caller and keyId to engine.json workerIdentity; put the matching SPKI public key in its
verificationKey. Keep this key separate from the facade signing key and the invoke-route credential.

**NON-PRODUCTION LIMIT:** a long-lived signing key held by the worker is for non-production alpha
use only and must be replaced before any production use. Security qualification remains open.
This credential path requires a second reviewer and explicit operator approval (Hermes R3) before merge.

Create an Ed25519 key pair outside the checkout using `openssl genpkey -algorithm ED25519`, protecting
the private output with restrictive permissions (umask 077). Derive its public key with
`openssl pkey -pubout`. The administrator stores the private output as a Secret using
`kubectl -n <ns> create secret generic <name> --from-file=<key>=<private-file>` and places only the
public output and key ID in engine configuration. Never include the private output in manifests,
environment variables, images or logs. No dispatch Secret needs periodic refreshing.

## 3. Render (the install check) and apply

```sh
pnpm --filter @falcone-workflow/engine run build
node packages/engine/dist/alpha/render.js --namespace <ns> \
  --engine-image <repo>@sha256:<digest> --worker-image <repo>@sha256:<digest> \
  --runtime-db-secret <name> --migration-db-secret <name> --engine-configmap <name> --worker-configmap <name> \
  --worker-signing-secret <name> --worker-signing-secret-key <key> --invoke-secret <name> --invoke-secret-key <key> \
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
Confirm the worker is ready and completes a task, then ten minutes later claims and completes another
without rewriting its signing Secret. Check engine logs for refused worker assertions.

Rollback: send Falcone's cohort back to Temporal first, then `kubectl -n <ns> delete deploy,svc,job,networkpolicy,serviceaccount -l workflow.falcone.io/alpha=true`.
Delete the worker signing Secret separately. This change adds no database migration.
Keep or drop the database as the administrator decides.

## Tests

`pnpm run test` covers the render check, the migration entry point (idempotence, refusal as runtime role)
and readiness on PostgreSQL. `FW_ALPHA_INSTALL_TEST=1` enables the opt-in server-side dry-run against a cluster
(reported skipped, with its reason, otherwise). Image builds need a container engine and are not part of CI.
