ALTER TABLE `messages` ADD `thread_seq` integer;--> statement-breakpoint
ALTER TABLE `teammates` ADD `left_at` text;--> statement-breakpoint
ALTER TABLE `threads` ADD `ref` text;--> statement-breakpoint
CREATE UNIQUE INDEX `messages_thread_seq` ON `messages` (`thread_id`,`thread_seq`);--> statement-breakpoint
CREATE INDEX `messages_sender` ON `messages` (`sender_id`,`thread_id`);--> statement-breakpoint
CREATE INDEX `messages_in_reply_to` ON `messages` (`in_reply_to`) WHERE "messages"."in_reply_to" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `threads_ref` ON `threads` (`ref`);--> statement-breakpoint
UPDATE `threads` SET `ref` = x.`ref` FROM (SELECT `id`, 'T' || strftime('%Y%m%d', `created_at`) || '-' || row_number() OVER (PARTITION BY substr(`created_at`, 1, 10) ORDER BY `created_at`, `id`) AS `ref` FROM `threads`) AS x WHERE `threads`.`id` = x.`id`;--> statement-breakpoint
UPDATE `messages` SET `thread_seq` = x.`seq` FROM (SELECT `store_seq`, row_number() OVER (PARTITION BY `thread_id` ORDER BY `created_at`, `store_seq`) AS `seq` FROM `messages`) AS x WHERE `messages`.`store_seq` = x.`store_seq`;
