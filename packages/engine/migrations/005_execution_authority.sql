CREATE TABLE execution_authorities (
  tenant_id text NOT NULL, workspace_id text NOT NULL, run_id text NOT NULL,
  reference text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, workspace_id, run_id),
  FOREIGN KEY (tenant_id, workspace_id, run_id) REFERENCES runs(tenant_id, workspace_id, id)
);
ALTER TABLE execution_authorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE execution_authorities FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON execution_authorities USING (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), '')) WITH CHECK (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''));
