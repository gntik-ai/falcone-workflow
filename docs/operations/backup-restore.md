# Backup and restore (RC 1, non-production)

Back up the engine's dedicated PostgreSQL database, including every schema,
policy, function, migration record and table. Use clients of major version at
least 16. The pg_dump major must not be older than the source server; the
pg_restore major must be at least the destination server major. Matching clients
are preferred, but newer clients are supported as described below.

The restore regression test requires both client executables. It checks `PATH`,
`pg_config --bindir`, and versioned `/usr/lib/postgresql/*/bin` installations.
It prefers the server major, then falls back to an installed client at least 16
and no older than the server. For a custom installation, set `PG_BINDIR` to its
bin directory (only that directory is searched). Missing compatible clients
are a test failure, never a skipped restore check.

Connect pg_dump as a superuser or a dedicated BYPASSRLS backup role with read
access to every engine table and schema. The migration owner and runtime role
cannot take a complete backup because tables use FORCE ROW LEVEL SECURITY.
Do not use `--enable-row-security` to work around this: it can omit rows hidden
by policies.
Take one custom-format snapshot while the engine is running:

```sh
pg_dump --format=custom --file=engine.dump --dbname="$SOURCE_DATABASE"
```

Keep the archive in access-controlled storage: workflow inputs and results may
be sensitive. Record the unprivileged migration owner and runtime role names,
role attributes, grants and ownership separately. Passwords and service secrets
must come from the deployment's secret management, never from this runbook or
workflow history. The backup does not contain Kubernetes secrets, external
stored files, serverless artifacts or other services' databases. Arrange those
backups separately when needed; this is not a coordinated cross-service snapshot.

Stop all processes connected to the destination. Create a new empty database
owned by a new unprivileged migration role and a separate unprivileged runtime
role (neither superuser, BYPASSRLS, CREATEDB, CREATEROLE nor inherited roles).
Provision fresh passwords through secret management. Connect as an authorized
restore administrator:

```sh
# OLD_OWNER is the migration owner name recorded with the backup.
# On a recovery cluster where it is absent, create a temporary placeholder.
psql --dbname="$RESTORED_ADMIN_DATABASE" --set=old_owner="$OLD_OWNER" \
  --set=ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE :"old_owner" NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
SQL
createdb --owner="$NEW_OWNER" "$RESTORED_DATABASE"
pg_restore --exit-on-error --no-owner --no-acl --role="$NEW_OWNER" \
  --dbname="$RESTORED_DATABASE" engine.dump
```

When using pg_restore 17 or newer with a PostgreSQL 16 destination, omit
`--exit-on-error` and capture stderr and the exit status. These clients emit
`SET transaction_timeout = 0;`, which PostgreSQL 16 does not recognize. Accept
exit status 1 only if the sole error is `unrecognized configuration parameter
"transaction_timeout"`, its command is exactly `SET transaction_timeout = 0;`,
and the final warning reports exactly one ignored error. Any other error or
exit status fails the restore. The regression test enforces this exact exception;
matching clients still use `--exit-on-error`.

`--no-owner --no-acl` retains role names in policies, so the placeholder must
exist **before** pg_restore. If the old owner already exists, omit CREATE ROLE
and do not drop that existing role. After restore, connect as the restore
administrator and execute the following (drop only a placeholder created above):

```sh
psql --dbname="$RESTORED_DATABASE" --set=new_owner="$NEW_OWNER" \
  --set=runtime="$NEW_RUNTIME" --set=old_owner="$OLD_OWNER" \
  --set=database="$RESTORED_DATABASE" --set=ON_ERROR_STOP=1 <<'SQL'
ALTER POLICY timer_discovery ON public.timers TO :"new_owner";
ALTER POLICY metrics_discovery ON public.runs TO :"new_owner";
ALTER POLICY metrics_discovery ON public.node_occurrences TO :"new_owner";
ALTER POLICY message_expiry_discovery ON public.workflow_messages TO :"new_owner";
ALTER POLICY message_receipt_expiry_discovery ON public.message_idempotency TO :"new_owner";
DROP ROLE :"old_owner"; -- omit if this was an existing role
REVOKE TEMPORARY ON DATABASE :"database" FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"runtime";
GRANT SELECT, INSERT, UPDATE, DELETE ON public.runs, public.node_occurrences,
  public.tasks, public.attempts, public.start_idempotency, public.timers,
  public.workflow_messages, public.message_idempotency, public.message_waits TO :"runtime";
GRANT SELECT, INSERT ON public.run_events, public.audit_records,
  public.pinned_plans, public.execution_authorities,
  public.run_control_idempotency TO :"runtime";
REVOKE ALL ON FUNCTION public.due_graph_timer_scopes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.due_graph_timer_scopes() TO :"runtime";
REVOKE ALL ON FUNCTION public.workflow_metrics_totals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_metrics_totals() TO :"runtime";
SELECT has_schema_privilege(:'runtime', 'public', 'CREATE') AS schema_create,
  has_database_privilege(:'runtime', current_database(), 'CREATE') AS database_create,
  has_database_privilege(:'runtime', current_database(), 'TEMPORARY') AS temporary;
-- All three results must be false.
SQL
```

The metrics policy and function statements require an archive containing migration
011. For an older archive, omit those metrics statements during restore and apply
migration 011 as the new migration owner before starting the new engine.

The message policy statements and grants on `workflow_messages`,
`message_idempotency` and `message_waits` require migration 012. For an older
archive, omit those statements and table names from the grants during restore,
then apply migration 012 as the new migration owner before starting the new engine.

These grants match the current engine migrations; retain the source grants with
the backup and compare them when recovering another engine version.
`--no-acl` deliberately omits old grants; already applied migrations do not
recreate those grants. Do not grant all privileges as a shortcut. Run the normal
engine migration command with the new owner and runtime identities. With the
same engine version it should apply zero migrations and preserve schema/data.
With `FWA_MIGRATION_URL` supplied securely for the new owner/database and
`FWA_RUNTIME_ROLE` set to the new runtime role, the built entry point is:

```sh
node packages/engine/dist/alpha/migrate-cli.js
```

Start engines **without workers**. Check completed and failed histories, waiting
runs, workspace isolation and start-idempotency replay. Looking first is not
read-only: pauses end, leases expire, and time limits can end runs while you look.
Without workers, the engine makes no outside task call. A begun task whose lease
expires follows the existing ambiguity policy; without `retryAmbiguous` it fails
with `LEASE_EXPIRED` and `ambiguous: true`.

Then start workers and check waiting work resumes. Keep the original installation
stopped or isolated during cutover. Steps that ran after the backup are not known
to the copy, so their outside effects can happen a second time. Reconcile those
effects using connector operation keys and downstream records before resuming
sensitive work. This check makes no production recovery claim: object versions,
cluster RPO/RTO measurements and point-in-time recovery remain in #264.
