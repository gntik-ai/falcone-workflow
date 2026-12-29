-- Additive: sub-flow lineage. runs.parent_id and runs.root_id exist since 001; these columns say which
-- step of the parent a child answers. Existing rows stay NULL.
ALTER TABLE runs ADD COLUMN parent_operation_id text;
ALTER TABLE runs ADD COLUMN parent_node_id text;
ALTER TABLE runs ADD COLUMN parent_item_index integer;
-- One child per step activation.
CREATE UNIQUE INDEX runs_children ON runs (tenant_id, workspace_id, parent_id, parent_operation_id) WHERE parent_id IS NOT NULL;
