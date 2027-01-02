-- Aggregate discovery uses the same unprivileged definer pattern as timer dispatch.
-- Runtime RLS policies remain unchanged. No identifier or user string is returned.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY metrics_discovery ON public.runs FOR SELECT TO %I USING (true)', current_user);
  EXECUTE format('CREATE POLICY metrics_discovery ON public.node_occurrences FOR SELECT TO %I USING (true)', current_user);
END $$;
CREATE INDEX metrics_ready_occurrences ON public.node_occurrences (run_id)
  WHERE state->>'status'='ready' AND state->>'cancelRequested' IS DISTINCT FROM 'true';
CREATE INDEX metrics_live_graphs ON public.node_occurrences (run_id)
  WHERE state->>'status'='running' AND state ? 'activations';
CREATE FUNCTION public.workflow_metrics_totals()
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $$
  WITH task_rows AS (
    SELECT CASE n.state->>'type'
        WHEN 'functions.invoke' THEN 'serverless'
        WHEN 'http.request' THEN 'connector' WHEN 'db.query' THEN 'connector'
        WHEN 'storage.put' THEN 'connector' WHEN 'storage.get' THEN 'connector'
        WHEN 'events.publish' THEN 'connector' WHEN 'email.send' THEN 'connector'
        WHEN 'llm.complete' THEN 'connector' ELSE 'other' END AS task_type,
      n.state, (n.state->'lease'->>'until')::timestamptz AS lease_until
    FROM public.node_occurrences n JOIN public.runs r
      ON (r.tenant_id,r.workspace_id,r.id)=(n.tenant_id,n.workspace_id,n.run_id)
    WHERE n.state->>'status'='ready' AND n.state->>'cancelRequested' IS DISTINCT FROM 'true'
      AND r.state->>'executionStatus'<>'terminal'
  ), task_totals AS (
    SELECT task_type, jsonb_build_object(
      'queue_age_seconds', COALESCE(max(GREATEST(0,extract(epoch FROM statement_timestamp()-(state->>'readyAt')::timestamptz)))
        FILTER (WHERE lease_until IS NULL OR lease_until<=statement_timestamp()),0),
      'running',count(*) FILTER (WHERE lease_until>statement_timestamp())) AS value
    FROM task_rows GROUP BY task_type
  ), waits AS (
    SELECT DISTINCT n.tenant_id,n.workspace_id,n.run_id,
      CASE a.value->>'phase' WHEN 'wait' THEN 'timer' WHEN 'approval' THEN 'approval'
        WHEN 'retry' THEN 'retry' WHEN 'subflow' THEN 'sub-flow' END AS wait_kind
    FROM public.node_occurrences n JOIN public.runs r
      ON (r.tenant_id,r.workspace_id,r.id)=(n.tenant_id,n.workspace_id,n.run_id)
    CROSS JOIN LATERAL jsonb_each(n.state->'activations') a
    WHERE n.state->>'status'='running' AND n.state ? 'activations'
      AND r.state->>'executionStatus'<>'terminal'
      AND a.value->>'done'='false' AND a.value->>'aborted' IS DISTINCT FROM 'true'
  ), wait_totals AS (
    SELECT wait_kind,count(*) AS value FROM waits WHERE wait_kind IS NOT NULL GROUP BY wait_kind
  )
  SELECT jsonb_build_object(
    'timer_lag_seconds',COALESCE((SELECT GREATEST(0,extract(epoch FROM statement_timestamp()-min(due_at))) FROM public.timers WHERE payload IS NOT NULL),0),
    'task_types',COALESCE((SELECT jsonb_object_agg(task_type,value) FROM task_totals),'{}'::jsonb),
    'waiting',COALESCE((SELECT jsonb_object_agg(wait_kind,value) FROM wait_totals),'{}'::jsonb))
$$;
REVOKE ALL ON FUNCTION public.workflow_metrics_totals() FROM PUBLIC;
