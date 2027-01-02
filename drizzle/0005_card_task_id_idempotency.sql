ALTER TABLE jobs ADD COLUMN card_task_id text;
--> statement-breakpoint
CREATE UNIQUE INDEX jobs_card_task_node_active_unique
  ON jobs (card_task_id, node_id)
  WHERE card_task_id IS NOT NULL AND status IN ('pending', 'done');
