PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_runtime_bindings` (
	`id` text PRIMARY KEY,
	`teammate_id` text NOT NULL,
	`kind` text NOT NULL,
	`descriptor` text NOT NULL,
	`active` integer NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_runtime_bindings_teammate_id_teammates_id_fk` FOREIGN KEY (`teammate_id`) REFERENCES `teammates`(`id`),
	CONSTRAINT "runtime_bindings_key" CHECK("id" is not null),
	CONSTRAINT "runtime_bindings_kind" CHECK("kind" in ('tmux', 'claude', 'codex', 'opencode', 'shell')),
	CONSTRAINT "runtime_bindings_descriptor" CHECK("descriptor" <> ''),
	CONSTRAINT "runtime_bindings_active" CHECK("active" in (0, 1)),
	CONSTRAINT "runtime_bindings_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
INSERT INTO `__new_runtime_bindings`(`id`, `teammate_id`, `kind`, `descriptor`, `active`, `created_at`) SELECT `id`, `teammate_id`, `kind`, `descriptor`, `active`, `created_at` FROM `runtime_bindings`;--> statement-breakpoint
DROP TABLE `runtime_bindings`;--> statement-breakpoint
ALTER TABLE `__new_runtime_bindings` RENAME TO `runtime_bindings`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX IF EXISTS `runtime_bindings_active_teammate`;--> statement-breakpoint
CREATE UNIQUE INDEX `runtime_bindings_active_pane` ON `runtime_bindings` (`teammate_id`) WHERE "runtime_bindings"."active" = 1 and "runtime_bindings"."kind" = 'tmux';--> statement-breakpoint
CREATE UNIQUE INDEX `runtime_bindings_active_chat` ON `runtime_bindings` (`teammate_id`) WHERE "runtime_bindings"."active" = 1 and "runtime_bindings"."kind" <> 'tmux';--> statement-breakpoint
CREATE UNIQUE INDEX `runtime_bindings_active_descriptor` ON `runtime_bindings` (`kind`,`descriptor`) WHERE "runtime_bindings"."active" = 1;