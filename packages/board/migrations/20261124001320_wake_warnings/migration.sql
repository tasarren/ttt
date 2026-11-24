ALTER TABLE `receipts` ADD `wake_warned_at` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_receipts` (
	`message_id` text NOT NULL,
	`recipient_id` text NOT NULL,
	`state` text NOT NULL,
	`mailbox_seq` integer,
	`enqueued_at` text NOT NULL,
	`notified_at` text,
	`wake_warned_at` text,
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
	CONSTRAINT "receipts_wake_warned_at" CHECK("wake_warned_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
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
INSERT INTO `__new_receipts`(`message_id`, `recipient_id`, `state`, `mailbox_seq`, `enqueued_at`, `notified_at`, `read_at`, `acked_at`, `cancelled_at`, `superseded_at`, `ack_note`, `superseded_by`, `read_by_session`, `read_by_window`, `acked_by_session`, `acked_by_window`, `cancelled_by_session`, `cancelled_by_window`, `source_record`) SELECT `message_id`, `recipient_id`, `state`, `mailbox_seq`, `enqueued_at`, `notified_at`, `read_at`, `acked_at`, `cancelled_at`, `superseded_at`, `ack_note`, `superseded_by`, `read_by_session`, `read_by_window`, `acked_by_session`, `acked_by_window`, `cancelled_by_session`, `cancelled_by_window`, `source_record` FROM `receipts`;--> statement-breakpoint
DROP TABLE `receipts`;--> statement-breakpoint
ALTER TABLE `__new_receipts` RENAME TO `receipts`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `receipts_mailbox` ON `receipts` (`recipient_id`,`state`);