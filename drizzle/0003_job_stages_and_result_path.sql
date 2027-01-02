ALTER TABLE jobs ADD COLUMN stage text NOT NULL DEFAULT 'dispatched';
--> statement-breakpoint
ALTER TABLE jobs ADD COLUMN dispatched_at integer;
--> statement-breakpoint
ALTER TABLE jobs ADD COLUMN started_at integer;
--> statement-breakpoint
ALTER TABLE jobs ADD COLUMN generated_at integer;
--> statement-breakpoint
ALTER TABLE jobs ADD COLUMN backfilled_at integer;
--> statement-breakpoint
ALTER TABLE jobs ADD COLUMN completed_seen_at integer;
--> statement-breakpoint
ALTER TABLE jobs ADD COLUMN stuck_suspected_at integer;
--> statement-breakpoint
ALTER TABLE jobs ADD COLUMN result_path text;
--> statement-breakpoint
UPDATE jobs SET dispatched_at = created_at WHERE task_id IS NOT NULL;
--> statement-breakpoint
UPDATE jobs SET stage = 'backfilled', backfilled_at = updated_at WHERE status = 'done';
--> statement-breakpoint
UPDATE jobs SET stage = 'failed' WHERE status = 'failed';
