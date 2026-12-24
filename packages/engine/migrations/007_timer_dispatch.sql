-- The definer is the unprivileged migration owner, never the runtime role.
-- FORCE RLS remains enabled; only this owner receives the discovery policy.
ALTER TABLE timers ADD COLUMN failure_count integer NOT NULL DEFAULT 0;
ALTER TABLE timers ADD COLUMN retry_at timestamptz;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY timer_discovery ON public.timers FOR SELECT TO %I USING (true)', current_user);
END $$;
CREATE INDEX timers_dispatch_due ON timers (due_at, retry_at) WHERE payload IS NOT NULL;
CREATE FUNCTION public.due_graph_timer_scopes()
RETURNS TABLE (tenant_id text, workspace_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT DISTINCT t.tenant_id, t.workspace_id FROM public.timers t
  WHERE t.payload IS NOT NULL AND t.due_at <= statement_timestamp()
    AND (t.retry_at IS NULL OR t.retry_at <= statement_timestamp())
$$;
REVOKE ALL ON FUNCTION public.due_graph_timer_scopes() FROM PUBLIC;
