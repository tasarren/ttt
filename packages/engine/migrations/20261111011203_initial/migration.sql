CREATE TABLE `deliveries` (
	`message_id` text NOT NULL,
	`recipient_id` text NOT NULL,
	`priority` text NOT NULL,
	`batch_ms` integer NOT NULL,
	`retry_ms` integer,
	`attempts` integer NOT NULL,
	`token` text,
	`binding_id` text,
	CONSTRAINT `deliveries_pk` PRIMARY KEY(`message_id`, `recipient_id`),
	CONSTRAINT `fk_deliveries_binding_id_runtime_bindings_id_fk` FOREIGN KEY (`binding_id`) REFERENCES `runtime_bindings`(`id`),
	CONSTRAINT `deliveries_receipt_fk` FOREIGN KEY (`message_id`,`recipient_id`) REFERENCES `receipts`(`message_id`,`recipient_id`),
	CONSTRAINT "deliveries_priority" CHECK("priority" in ('normal', 'urgent')),
	CONSTRAINT "deliveries_numbers" CHECK("batch_ms" >= 0 and "attempts" >= 0 and ("retry_ms" is null or "retry_ms" >= 0)),
	CONSTRAINT "deliveries_attempt" CHECK(("token" is null) = ("binding_id" is null))
);
--> statement-breakpoint
CREATE TABLE `idle_streaks` (
	`teammate_id` text PRIMARY KEY,
	`count` integer NOT NULL,
	`boot_id` text NOT NULL,
	`uptime_ms` integer NOT NULL,
	`wall_ms` integer NOT NULL,
	CONSTRAINT `fk_idle_streaks_teammate_id_teammates_id_fk` FOREIGN KEY (`teammate_id`) REFERENCES `teammates`(`id`),
	CONSTRAINT "idle_streaks_key" CHECK("teammate_id" is not null),
	CONSTRAINT "idle_streaks_count" CHECK("count" >= 0)
);
--> statement-breakpoint
CREATE TABLE `import_ledger` (
	`id` integer PRIMARY KEY,
	`imported_at` text NOT NULL,
	`source_digest` text NOT NULL,
	`source_manifest` text NOT NULL,
	`identity_mapping` text NOT NULL,
	`report` text NOT NULL,
	CONSTRAINT "import_ledger_singleton" CHECK("id" = 1),
	CONSTRAINT "import_ledger_imported_at" CHECK("imported_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "import_ledger_source_digest" CHECK(length("source_digest") = 64 and "source_digest" not glob '*[^0-9a-f]*')
);
--> statement-breakpoint
CREATE TABLE `layouts` (
	`name` text PRIMARY KEY,
	`version` integer NOT NULL,
	`revision` integer NOT NULL,
	`content` text NOT NULL,
	`data` text NOT NULL,
	`source_session` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "layouts_key" CHECK("name" is not null),
	CONSTRAINT "layouts_name" CHECK("name" <> '' and "name" not glob '*[^A-Za-z0-9_-]*'),
	CONSTRAINT "layouts_version" CHECK("version" = 1),
	CONSTRAINT "layouts_revision" CHECK("revision" >= 1),
	CONSTRAINT "layouts_content" CHECK("content" <> ''),
	CONSTRAINT "layouts_data" CHECK("data" <> ''),
	CONSTRAINT "layouts_source_session" CHECK("source_session" is null or "source_session" <> ''),
	CONSTRAINT "layouts_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "layouts_updated_at" CHECK("updated_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
CREATE TABLE `mailbox_sequences` (
	`teammate_id` text PRIMARY KEY,
	`next_seq` integer NOT NULL,
	CONSTRAINT `fk_mailbox_sequences_teammate_id_teammates_id_fk` FOREIGN KEY (`teammate_id`) REFERENCES `teammates`(`id`),
	CONSTRAINT "mailbox_sequences_key" CHECK("teammate_id" is not null),
	CONSTRAINT "mailbox_sequences_next_seq" CHECK("next_seq" > 0)
);
--> statement-breakpoint
CREATE TABLE `message_recipients` (
	`message_id` text NOT NULL,
	`position` integer NOT NULL,
	`teammate_id` text NOT NULL,
	CONSTRAINT `message_recipients_pk` PRIMARY KEY(`message_id`, `position`),
	CONSTRAINT `fk_message_recipients_message_id_messages_id_fk` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`),
	CONSTRAINT `fk_message_recipients_teammate_id_teammates_id_fk` FOREIGN KEY (`teammate_id`) REFERENCES `teammates`(`id`),
	CONSTRAINT `message_recipients_teammate` UNIQUE(`message_id`,`teammate_id`),
	CONSTRAINT "message_recipients_position" CHECK("position" >= 0)
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`store_seq` integer PRIMARY KEY AUTOINCREMENT,
	`id` text NOT NULL UNIQUE,
	`thread_id` text NOT NULL,
	`sender_id` text NOT NULL,
	`created_at` text NOT NULL,
	`kind` text NOT NULL,
	`priority` text NOT NULL,
	`reply_expected` integer NOT NULL,
	`in_reply_to` text,
	`subject` text,
	`replace_key` text,
	`expires_at` text,
	`body` text NOT NULL,
	`body_bytes` integer NOT NULL,
	`body_sha256` text NOT NULL,
	`source_meta` text,
	CONSTRAINT `fk_messages_thread_id_threads_id_fk` FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`),
	CONSTRAINT `fk_messages_sender_id_teammates_id_fk` FOREIGN KEY (`sender_id`) REFERENCES `teammates`(`id`),
	CONSTRAINT "messages_kind" CHECK("kind" in ('message', 'reply', 'broadcast')),
	CONSTRAINT "messages_priority" CHECK("priority" in ('normal', 'urgent')),
	CONSTRAINT "messages_reply_expected" CHECK("reply_expected" in (0, 1)),
	CONSTRAINT "messages_replace_key" CHECK("replace_key" <> ''),
	CONSTRAINT "messages_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "messages_expires_at" CHECK("expires_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "messages_body_bytes" CHECK("body_bytes" >= 0),
	CONSTRAINT "messages_body_sha256" CHECK(length("body_sha256") = 64 and "body_sha256" not glob '*[^0-9a-f]*')
);
--> statement-breakpoint
CREATE TABLE `operation_result_bodies` (
	`request_id` text NOT NULL,
	`position` integer NOT NULL,
	`message_id` text NOT NULL,
	CONSTRAINT `operation_result_bodies_pk` PRIMARY KEY(`request_id`, `position`),
	CONSTRAINT `fk_operation_result_bodies_request_id_operation_results_request_id_fk` FOREIGN KEY (`request_id`) REFERENCES `operation_results`(`request_id`),
	CONSTRAINT `fk_operation_result_bodies_message_id_messages_id_fk` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`),
	CONSTRAINT "operation_result_bodies_position" CHECK("position" >= 0)
);
--> statement-breakpoint
CREATE TABLE `operation_results` (
	`request_id` text PRIMARY KEY,
	`incarnation` text NOT NULL,
	`op` text NOT NULL,
	`actor_id` text NOT NULL,
	`input_version` integer NOT NULL,
	`result_version` integer NOT NULL,
	`request` text NOT NULL,
	`result` text NOT NULL,
	`previous_request_id` text UNIQUE,
	`committed_at` text NOT NULL,
	CONSTRAINT `fk_operation_results_actor_id_teammates_id_fk` FOREIGN KEY (`actor_id`) REFERENCES `teammates`(`id`),
	CONSTRAINT `fk_operation_results_previous_request_id_operation_results_request_id_fk` FOREIGN KEY (`previous_request_id`) REFERENCES `operation_results`(`request_id`),
	CONSTRAINT "operation_results_key" CHECK("request_id" is not null),
	CONSTRAINT "operation_results_op" CHECK("op" in ('send', 'reply', 'broadcast', 'read', 'ack', 'ack-all', 'cancel', 'wait', 'wait-finish', 'wait-claim')),
	CONSTRAINT "operation_results_committed_at" CHECK("committed_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
CREATE TABLE `receipts` (
	`message_id` text NOT NULL,
	`recipient_id` text NOT NULL,
	`state` text NOT NULL,
	`mailbox_seq` integer,
	`enqueued_at` text NOT NULL,
	`notified_at` text,
	`read_at` text,
	`acked_at` text,
	`cancelled_at` text,
	`superseded_at` text,
	`ack_note` text,
	`superseded_by` text,
	`read_by_session` text,
	`read_by_window` text,
	`acked_by_session` text,
	`acked_by_window` text,
	`cancelled_by_session` text,
	`cancelled_by_window` text,
	`source_record` text,
	CONSTRAINT `receipts_pk` PRIMARY KEY(`message_id`, `recipient_id`),
	CONSTRAINT `receipts_recipient_fk` FOREIGN KEY (`message_id`,`recipient_id`) REFERENCES `message_recipients`(`message_id`,`teammate_id`),
	CONSTRAINT "receipts_state" CHECK("state" in ('unread', 'read', 'acked', 'superseded', 'cancelled')),
	CONSTRAINT "receipts_mailbox_seq" CHECK("source_record" is not null or ("mailbox_seq" is not null and "mailbox_seq" > 0)),
	CONSTRAINT "receipts_enqueued_at" CHECK("enqueued_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "receipts_notified_at" CHECK("notified_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "receipts_read_at" CHECK("read_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "receipts_acked_at" CHECK("acked_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "receipts_cancelled_at" CHECK("cancelled_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "receipts_superseded_at" CHECK("superseded_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "receipts_read_by" CHECK(("read_by_session" is null) = ("read_by_window" is null)),
	CONSTRAINT "receipts_acked_by" CHECK(("acked_by_session" is null) = ("acked_by_window" is null)),
	CONSTRAINT "receipts_cancelled_by" CHECK(("cancelled_by_session" is null) = ("cancelled_by_window" is null)),
	CONSTRAINT "receipts_state_facts" CHECK("source_record" is not null or case "state"
    when 'read' then "read_at" is not null
    when 'acked' then "acked_at" is not null
    when 'cancelled' then "cancelled_at" is not null
    when 'superseded' then "superseded_at" is not null
    else 1 end)
);
--> statement-breakpoint
CREATE TABLE `runtime_bindings` (
	`id` text PRIMARY KEY,
	`teammate_id` text NOT NULL,
	`kind` text NOT NULL,
	`descriptor` text NOT NULL,
	`active` integer NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_runtime_bindings_teammate_id_teammates_id_fk` FOREIGN KEY (`teammate_id`) REFERENCES `teammates`(`id`),
	CONSTRAINT "runtime_bindings_key" CHECK("id" is not null),
	CONSTRAINT "runtime_bindings_kind" CHECK("kind" in ('tmux')),
	CONSTRAINT "runtime_bindings_descriptor" CHECK("descriptor" <> ''),
	CONSTRAINT "runtime_bindings_active" CHECK("active" in (0, 1)),
	CONSTRAINT "runtime_bindings_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
CREATE TABLE `session_records` (
	`session` text PRIMARY KEY,
	`version` integer NOT NULL,
	`revision` integer NOT NULL,
	`content` text NOT NULL,
	`data` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "session_records_key" CHECK("session" is not null),
	CONSTRAINT "session_records_session" CHECK("session" <> '' and "session" not glob '*[^A-Za-z0-9_-]*'),
	CONSTRAINT "session_records_version" CHECK("version" = 1),
	CONSTRAINT "session_records_revision" CHECK("revision" >= 1),
	CONSTRAINT "session_records_content" CHECK("content" <> ''),
	CONSTRAINT "session_records_data" CHECK("data" <> ''),
	CONSTRAINT "session_records_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "session_records_updated_at" CHECK("updated_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`name_key` text NOT NULL UNIQUE,
	`created_at` text NOT NULL,
	CONSTRAINT "sessions_key" CHECK("id" is not null),
	CONSTRAINT "sessions_name" CHECK("name" <> '' and "name" not glob '*[^A-Za-z0-9_-]*'),
	CONSTRAINT "sessions_name_key" CHECK("name_key" = lower("name")),
	CONSTRAINT "sessions_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
CREATE TABLE `store_meta` (
	`id` integer PRIMARY KEY,
	`schema_version` integer NOT NULL,
	`min_reader_version` integer NOT NULL,
	`schema_digest` text NOT NULL,
	`incarnation` text NOT NULL,
	`created_at` text NOT NULL,
	`write_count` integer NOT NULL,
	CONSTRAINT "store_meta_singleton" CHECK("id" = 1),
	CONSTRAINT "store_meta_schema_digest" CHECK(length("schema_digest") = 64 and "schema_digest" not glob '*[^0-9a-f]*'),
	CONSTRAINT "store_meta_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
	CONSTRAINT "store_meta_write_count" CHECK("write_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE `teammates` (
	`id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`origin` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_teammates_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`),
	CONSTRAINT `teammates_session_name_key` UNIQUE(`session_id`,`name_key`),
	CONSTRAINT "teammates_key" CHECK("id" is not null),
	CONSTRAINT "teammates_name" CHECK("name" <> '' and "name" not glob '*[^A-Za-z0-9_-]*'),
	CONSTRAINT "teammates_name_key" CHECK("name_key" = lower("name")),
	CONSTRAINT "teammates_origin" CHECK("origin" in ('tmux', 'native', 'imported')),
	CONSTRAINT "teammates_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
CREATE TABLE `threads` (
	`id` text PRIMARY KEY,
	`creator_session_id` text,
	`subject` text,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_threads_creator_session_id_sessions_id_fk` FOREIGN KEY (`creator_session_id`) REFERENCES `sessions`(`id`),
	CONSTRAINT "threads_key" CHECK("id" is not null),
	CONSTRAINT "threads_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
CREATE TABLE `tmux_session_bindings` (
	`id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`descriptor` text NOT NULL,
	`session_object_id` text NOT NULL,
	`session_created` text NOT NULL,
	`active` integer NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `fk_tmux_session_bindings_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`),
	CONSTRAINT "tmux_session_bindings_key" CHECK("id" is not null),
	CONSTRAINT "tmux_session_bindings_descriptor" CHECK("descriptor" <> ''),
	CONSTRAINT "tmux_session_bindings_object" CHECK("session_object_id" <> ''),
	CONSTRAINT "tmux_session_bindings_created" CHECK("session_created" <> ''),
	CONSTRAINT "tmux_session_bindings_active" CHECK("active" in (0, 1)),
	CONSTRAINT "tmux_session_bindings_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
--> statement-breakpoint
CREATE TABLE `waits` (
	`id` text PRIMARY KEY,
	`actor_id` text NOT NULL,
	`kind` text NOT NULL,
	`thread_id` text,
	`opened_by` text NOT NULL UNIQUE,
	`audience` text NOT NULL,
	`policy` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`boot_id` text NOT NULL,
	`uptime_deadline_ms` integer NOT NULL,
	`wall_deadline_ms` integer NOT NULL,
	`claim` text,
	`generation` integer NOT NULL,
	`state` text NOT NULL,
	`reason` text,
	`arrival_request_id` text,
	CONSTRAINT `fk_waits_actor_id_teammates_id_fk` FOREIGN KEY (`actor_id`) REFERENCES `teammates`(`id`),
	CONSTRAINT `fk_waits_thread_id_threads_id_fk` FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`),
	CONSTRAINT `fk_waits_opened_by_operation_results_request_id_fk` FOREIGN KEY (`opened_by`) REFERENCES `operation_results`(`request_id`),
	CONSTRAINT `fk_waits_arrival_request_id_operation_results_request_id_fk` FOREIGN KEY (`arrival_request_id`) REFERENCES `operation_results`(`request_id`),
	CONSTRAINT "waits_key" CHECK("id" is not null),
	CONSTRAINT "waits_kind" CHECK("kind" in ('any', 'thread')),
	CONSTRAINT "waits_thread" CHECK(("kind" = 'thread') = ("thread_id" is not null)),
	CONSTRAINT "waits_state" CHECK("state" in ('active', 'arrived', 'timed-out', 'interrupted')),
	CONSTRAINT "waits_policy" CHECK("policy" in ('default', 'explicit', 'send')),
	CONSTRAINT "waits_terminal_claim" CHECK("state" = 'active' or "claim" is null),
	CONSTRAINT "waits_reason" CHECK("reason" is null or "state" = 'interrupted'),
	CONSTRAINT "waits_arrival" CHECK(("state" = 'arrived') = ("arrival_request_id" is not null)),
	CONSTRAINT "waits_numbers" CHECK("duration_ms" > 0 and "generation" >= 0)
);
--> statement-breakpoint
CREATE INDEX `deliveries_recipient` ON `deliveries` (`recipient_id`);--> statement-breakpoint
CREATE INDEX `deliveries_token` ON `deliveries` (`token`);--> statement-breakpoint
CREATE INDEX `messages_thread_order` ON `messages` (`thread_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `messages_replacement` ON `messages` (`sender_id`,`replace_key`,`store_seq`) WHERE "messages"."replace_key" is not null;--> statement-breakpoint
CREATE INDEX `messages_expiry` ON `messages` (`expires_at`) WHERE "messages"."expires_at" is not null;--> statement-breakpoint
CREATE INDEX `operation_result_bodies_message` ON `operation_result_bodies` (`message_id`);--> statement-breakpoint
CREATE INDEX `receipts_mailbox` ON `receipts` (`recipient_id`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `runtime_bindings_active_teammate` ON `runtime_bindings` (`teammate_id`) WHERE "runtime_bindings"."active" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `runtime_bindings_active_descriptor` ON `runtime_bindings` (`kind`,`descriptor`) WHERE "runtime_bindings"."active" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `tmux_session_bindings_active_session` ON `tmux_session_bindings` (`session_id`) WHERE "tmux_session_bindings"."active" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `tmux_session_bindings_active_descriptor` ON `tmux_session_bindings` (`descriptor`) WHERE "tmux_session_bindings"."active" = 1;--> statement-breakpoint
CREATE INDEX `waits_actor` ON `waits` (`actor_id`,`state`);--> statement-breakpoint
CREATE INDEX `waits_claim` ON `waits` (`claim`);