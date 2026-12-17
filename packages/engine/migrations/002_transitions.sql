CREATE TABLE timers (
  tenant_id text NOT NULL, workspace_id text NOT NULL, run_id text NOT NULL,
  id text NOT NULL, due_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id, run_id, id),
  FOREIGN KEY (tenant_id, workspace_id, run_id) REFERENCES runs(tenant_id, workspace_id, id)
);
ALTER TABLE timers ENABLE ROW LEVEL SECURITY;
ALTER TABLE timers FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON timers USING (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), '')) WITH CHECK (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''));
