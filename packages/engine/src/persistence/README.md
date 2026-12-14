Persistence runtime callers inject ConnectionSettings (including the pool budget in
`max`) and pass authorization-verified tenant/workspace scope to `transaction`.
Do not derive scope from workflow input. The migration module is a separate
entrypoint and must never be imported by workers. Provision a dedicated database
owned by the migration login and a separate runtime login; neither may have
superuser, BYPASSRLS, role administration, database creation or inherited elevated
privileges. Migration credentials belong only in the migration process.

Tests require PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE. The test admin
must be able to create and remove disposable databases and login roles. Passwords
are read from the environment, never logged. Tests use random database/role names
and clean them up in finally blocks. KubeConfig loads the existing KUBECONFIG;
no additional API URL or token variables are required.

FW_TEST_NAMESPACE_MODE defaults to create; namespace denial fails before any
other mutation and names the shared-mode switch. With shared mode,
FW_TEST_NAMESPACE must name fw-test-* or the operator-authorized
in-falcone-staging namespace. A run-named, run-labelled ConfigMap exercises
cluster access and is deleted only after checking ownership. PostgreSQL uses the
injected endpoint (the sandbox supplies a local PostgreSQL service); no cluster
service is assumed reachable directly. Missing settings fail the suite.

Run `pnpm run typecheck` and `pnpm run test` from the repository root.
