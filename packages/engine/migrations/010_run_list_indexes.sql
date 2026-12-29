-- One stored elementary state keeps status equality indexable through RLS.
-- Generated storage backfills existing runs and follows every state update.
ALTER TABLE runs ADD COLUMN list_state text GENERATED ALWAYS AS (
  CASE WHEN state->>'executionStatus' = 'terminal' THEN state->>'terminalOutcome'
       ELSE state->>'executionStatus' END
) STORED;
CREATE INDEX runs_list_state_time ON runs (tenant_id, workspace_id, list_state, created_at DESC NULLS LAST, id DESC);
-- Plain timestamp keys remain usable through the runtime role's RLS boundary.
CREATE INDEX runs_list_time ON runs (tenant_id, workspace_id, created_at DESC NULLS LAST, id DESC);
CREATE INDEX runs_list_flow_time ON runs (tenant_id, workspace_id, flow_ref, created_at DESC NULLS LAST, id DESC);
DROP INDEX runs_newest;
ANALYZE runs;
