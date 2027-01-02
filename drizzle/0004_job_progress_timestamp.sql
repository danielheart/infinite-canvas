ALTER TABLE jobs ADD COLUMN progress_at integer;
--> statement-breakpoint
UPDATE jobs SET progress_at = updated_at;
