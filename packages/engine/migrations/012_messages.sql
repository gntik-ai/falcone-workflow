-- Additive message inbox and payload-free acceptance receipts. There is deliberately
-- no dependency on a run: early messages and their expiry outlive open runs.
CREATE TABLE workflow_messages (
  tenant_id text NOT NULL,
  workspace_id text NOT NULL,
  id text NOT NULL,
  message text NOT NULL CHECK (message ~ '^[a-z0-9._-]{1,100}$'),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  flow_ref text CHECK (length(flow_ref) BETWEEN 1 AND 256),
  payload jsonb NOT NULL,
  payload_bytes integer NOT NULL CHECK (payload_bytes BETWEEN 0 AND 262144),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '24 hours'),
  PRIMARY KEY (tenant_id, workspace_id, id)
);
CREATE INDEX workflow_messages_matching ON workflow_messages
  (tenant_id, workspace_id, message, key, accepted_at, id);
CREATE INDEX workflow_messages_expiry ON workflow_messages (expires_at);
ALTER TABLE workflow_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE workflow_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workflow_messages
  USING (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''));

CREATE TABLE message_idempotency (
  tenant_id text NOT NULL,
  workspace_id text NOT NULL,
  key text NOT NULL,
  body_hash text NOT NULL CHECK (body_hash ~ '^sha256:[a-f0-9]{64}$'),
  answer jsonb NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 days'),
  PRIMARY KEY (tenant_id, workspace_id, key)
);
CREATE INDEX message_idempotency_expiry ON message_idempotency (expires_at);
ALTER TABLE message_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_idempotency FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON message_idempotency
  USING (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''));

-- Discovery returns scope identifiers only. Its owner is the unprivileged migration
-- role, with the same narrow discovery exception used by durable graph timers.
DO $$ BEGIN
  EXECUTE format('CREATE POLICY message_expiry_discovery ON public.workflow_messages FOR SELECT TO %I USING (true)', current_user);
  EXECUTE format('CREATE POLICY message_receipt_expiry_discovery ON public.message_idempotency FOR SELECT TO %I USING (true)', current_user);
END $$;
CREATE OR REPLACE FUNCTION public.due_graph_timer_scopes()
RETURNS TABLE (tenant_id text, workspace_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT t.tenant_id, t.workspace_id FROM public.timers t
  WHERE t.payload IS NOT NULL AND t.due_at <= statement_timestamp()
    AND (t.retry_at IS NULL OR t.retry_at <= statement_timestamp())
  UNION
  SELECT m.tenant_id, m.workspace_id FROM public.workflow_messages m
  WHERE m.expires_at <= statement_timestamp()
  UNION
  SELECT m.tenant_id, m.workspace_id FROM public.message_idempotency m
  WHERE m.expires_at <= statement_timestamp()
$$;

-- A live wait is indexed independently of interpreter JSON. The operation identity
-- distinguishes revisits to the same graph node and preserves FIFO across restart.
CREATE TABLE message_waits (
  tenant_id text NOT NULL,
  workspace_id text NOT NULL,
  run_id text NOT NULL,
  operation_id text NOT NULL,
  node_id text NOT NULL,
  message text NOT NULL,
  key text NOT NULL,
  flow_ref text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, workspace_id, run_id, operation_id),
  FOREIGN KEY (tenant_id, workspace_id, run_id) REFERENCES runs (tenant_id, workspace_id, id)
);
CREATE INDEX message_waits_matching ON message_waits
  (tenant_id, workspace_id, message, key, started_at, run_id, operation_id);
ALTER TABLE message_waits ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_waits FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON message_waits
  USING (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''))
  WITH CHECK (tenant_id = nullif(current_setting('fw.tenant', true), '') AND workspace_id = nullif(current_setting('fw.workspace', true), ''));

-- Bound status-output redaction to the selected run trees, including reruns.
CREATE INDEX runs_message_tree ON runs (tenant_id, workspace_id, root_id);

CREATE OR REPLACE FUNCTION public.workflow_metrics_totals()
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
        WHEN 'message' THEN 'signal' WHEN 'retry' THEN 'retry' WHEN 'subflow' THEN 'sub-flow' END AS wait_kind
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
