# Issue #438 review and publication notes

The worker's concrete alpha bootstrap resolves the claimed execution authority
against the engine before reading the installation invoke-route Secret. The engine
bootstrap composes the existing #434 signed facade verifier with a separate signed
worker verifier and #437's committed authority adapter. #420 can import
`startAlphaEngineHost` and `startAlphaWorkerHost` directly, without writing a module.
Configuration is documented in the worker README and engine API README.

**NON-PRODUCTION LIMIT:** the worker presents one installation-wide service
credential to Falcone's invoke route, the engine's binding is the only per-task
gate, and Falcone does not check per task. It must be closed before any production
use (falcone #1533 and client #275); it stands beside the open
security-qualification question. Include this paragraph in the platform-published
pull request. #275 remains open.

R3: obtain a second reviewer and explicit administrator approval before merge.
Merge only; do not deploy, publish an image or provision a credential. Record the
merged revision and final root test output after publication. Administrator-supplied
Secret and staging identities remain prerequisites; falcone #2166 supplies the
first staging flow proof. #420's consumer adoption must be checked after merge.

Local validation (2026-12-18): `pnpm run typecheck` and `pnpm run test`
passed. The root suite passed 415 tests (50 worker, 178 engine), with no failures
or skips. Worker coverage includes the real PostgreSQL resolver behind #434's
signed worker identity, one Falcone invocation per valid claim, a synthetic Secret
provider, each authorization denial, an unresponsive engine, startup refusals,
and credential scans of errors, runtime logs and every persisted application table.
The shared-namespace harness completed in the configured test namespace and
cleaned up its own marker. This does not establish staging flow qualification.
Documentation generation and `git diff --check` also passed.
