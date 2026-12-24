-- Nullable payload preserves timers written by earlier transition clients.
ALTER TABLE timers ADD COLUMN payload jsonb;
CREATE INDEX timers_graph_due ON timers (tenant_id, workspace_id, due_at, run_id)
  WHERE payload IS NOT NULL;
