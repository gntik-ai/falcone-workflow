-- Additive: run history, list and controls. Every new column is nullable or defaulted so
-- rows and events written before this migration stay valid.
-- Columns are added nullable first: rows written before this migration keep NULL (unknown time) instead of
-- receiving the migration's own clock. The default applies only to rows inserted afterwards.
ALTER TABLE run_events ADD COLUMN at timestamptz;
ALTER TABLE run_events ALTER COLUMN at SET DEFAULT clock_timestamp();
ALTER TABLE runs ADD COLUMN created_at timestamptz;
ALTER TABLE runs ALTER COLUMN created_at SET DEFAULT clock_timestamp();
ALTER TABLE runs ADD COLUMN finished_at timestamptz;
ALTER TABLE runs ADD COLUMN flow_ref text;
ALTER TABLE runs ADD COLUMN definition_version text;
ALTER TABLE runs ADD COLUMN rerun_of text;
ALTER TABLE runs ADD COLUMN request jsonb;
CREATE INDEX runs_newest ON runs (tenant_id, workspace_id, (COALESCE(created_at, '-infinity'::timestamptz)) DESC, id DESC);
CREATE TABLE run_control_idempotency (
  tenant_id text NOT NULL, workspace_id text NOT NULL, run_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('cancel','rerun')), key text NOT NULL,
  status integer NOT NULL, response jsonb NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id, run_id, action, key),
  FOREIGN KEY (tenant_id, workspace_id, run_id) REFERENCES runs(tenant_id, workspace_id, id)
);
ALTER TABLE run_control_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_control_idempotency FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON run_control_idempotency USING (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), '')) WITH CHECK (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''));
