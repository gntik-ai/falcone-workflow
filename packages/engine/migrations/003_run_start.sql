ALTER TABLE start_idempotency ADD COLUMN request jsonb;
CREATE TABLE pinned_plans (
  tenant_id text NOT NULL, workspace_id text NOT NULL, flow_id text NOT NULL,
  hash text NOT NULL, definition_version text NOT NULL, interpreter_version text NOT NULL,
  plan jsonb NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id, flow_id, hash)
);
ALTER TABLE pinned_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE pinned_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON pinned_plans USING (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), '')) WITH CHECK (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''));
