ALTER TABLE pinned_plans ADD COLUMN publication jsonb;
CREATE UNIQUE INDEX pinned_plans_version ON pinned_plans (tenant_id, workspace_id, flow_id, definition_version);
CREATE FUNCTION immutable_pinned_plan() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published plans are immutable' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER immutable_pinned_plan BEFORE UPDATE OR DELETE ON pinned_plans
FOR EACH ROW EXECUTE FUNCTION immutable_pinned_plan();
