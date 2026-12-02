CREATE TABLE `queued_wakes` (
	`token` text PRIMARY KEY,
	`binding_id` text NOT NULL,
	`external_id` text NOT NULL,
	`registration` text NOT NULL,
	`refs` text NOT NULL,
	`created_at` text NOT NULL,
	`attempts` integer NOT NULL,
	`retry_ms` integer,
	CONSTRAINT `fk_queued_wakes_binding_id_runtime_bindings_id_fk` FOREIGN KEY (`binding_id`) REFERENCES `runtime_bindings`(`id`),
	CONSTRAINT "queued_wakes_key" CHECK("token" is not null),
	CONSTRAINT "queued_wakes_external_id" CHECK("external_id" <> ''),
	CONSTRAINT "queued_wakes_registration" CHECK("registration" <> ''),
	CONSTRAINT "queued_wakes_refs" CHECK("refs" <> ''),
	CONSTRAINT "queued_wakes_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "queued_wakes_numbers" CHECK("attempts" >= 0 and ("retry_ms" is null or "retry_ms" >= 0))
);
--> statement-breakpoint
CREATE INDEX `queued_wakes_created` ON `queued_wakes` (`created_at`);