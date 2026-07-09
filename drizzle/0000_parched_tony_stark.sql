CREATE TABLE `artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`path` text NOT NULL,
	`size` integer NOT NULL,
	`content_type` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `artifacts_run_idx` ON `artifacts` (`run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `artifacts_run_path_idx` ON `artifacts` (`run_id`,`path`);--> statement-breakpoint
CREATE TABLE `audit_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`actor` text NOT NULL,
	`action` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`outcome` text NOT NULL,
	`detail_json` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audit_logs_owner_created_idx` ON `audit_logs` (`owner_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `deployments` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`deploy_target` text NOT NULL,
	`artifact_path` text,
	`status` text NOT NULL,
	`url` text,
	`error_code` text,
	`error_message` text,
	`logs_json` text,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `deployments_run_idx` ON `deployments` (`run_id`);--> statement-breakpoint
CREATE INDEX `deployments_owner_idx` ON `deployments` (`owner_id`);--> statement-breakpoint
CREATE TABLE `run_logs` (
	`run_id` text NOT NULL,
	`seq` integer NOT NULL,
	`timestamp` integer NOT NULL,
	`stream` text NOT NULL,
	`content` text NOT NULL,
	PRIMARY KEY(`run_id`, `seq`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`status` text NOT NULL,
	`source_repo_url` text NOT NULL,
	`source_ref` text,
	`agent_type` text NOT NULL,
	`prompt` text NOT NULL,
	`provider` text NOT NULL,
	`env_json` text NOT NULL,
	`secret_refs_json` text NOT NULL,
	`timeout_seconds` integer NOT NULL,
	`artifact_paths_json` text,
	`idempotency_key` text,
	`idempotency_payload_hash` text,
	`deadline_at` integer,
	`runtime_ref_json` text,
	`base_sha` text,
	`error_code` text,
	`error_message` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`artifacts_collected_at` integer
);
--> statement-breakpoint
CREATE INDEX `runs_owner_created_idx` ON `runs` (`owner_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `runs_status_idx` ON `runs` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `runs_owner_idempotency_key_idx` ON `runs` (`owner_id`,`idempotency_key`) WHERE "runs"."idempotency_key" IS NOT NULL;