ALTER TABLE `teammates` ADD `previous_name` text;--> statement-breakpoint
ALTER TABLE `teammates` ADD `previous_name_key` text CONSTRAINT "teammates_previous_name" CHECK(("previous_name" is null and "previous_name_key" is null)
    or ("previous_name" <> '' and "previous_name" not glob '*[^A-Za-z0-9_-]*' and "previous_name_key" = lower("previous_name")));--> statement-breakpoint
ALTER TABLE `threads` ADD `state` text DEFAULT 'open' NOT NULL CONSTRAINT "threads_state" CHECK("state" in ('open', 'closed'));--> statement-breakpoint
ALTER TABLE `threads` ADD `closed_at` text CONSTRAINT "threads_closed_at" CHECK("closed_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z');--> statement-breakpoint
ALTER TABLE `threads` ADD `closed_by` text REFERENCES teammates(id) CONSTRAINT "threads_closed" CHECK(("state" = 'closed') = ("closed_at" is not null) and ("closed_at" is null) = ("closed_by" is null));--> statement-breakpoint
ALTER TABLE `threads` ADD `root_sender_id` text REFERENCES teammates(id);--> statement-breakpoint
UPDATE `threads` SET `root_sender_id` = (SELECT `sender_id` FROM `messages` WHERE `messages`.`id` = `threads`.`id`);--> statement-breakpoint
CREATE INDEX `teammates_previous_name` ON `teammates` (`session_id`,`previous_name_key`) WHERE "teammates"."previous_name_key" is not null;--> statement-breakpoint
CREATE INDEX `threads_open` ON `threads` (`creator_session_id`,`created_at`) WHERE "threads"."state" = 'open';
