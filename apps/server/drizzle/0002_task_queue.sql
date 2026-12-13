ALTER TABLE `tasks` ADD `prompt` text;
--> statement-breakpoint
ALTER TABLE `tasks` ADD `request_id` text;
--> statement-breakpoint
ALTER TABLE `tasks` ADD `workflow_id` text;
--> statement-breakpoint
ALTER TABLE `tasks` ADD `depends_on_task_id` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_tasks_request_id` ON `tasks` (`request_id`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_workflow` ON `tasks` (`workflow_id`);
--> statement-breakpoint
CREATE INDEX `idx_tasks_status_session_created` ON `tasks` (`status`,`session_id`,`created_at`);
