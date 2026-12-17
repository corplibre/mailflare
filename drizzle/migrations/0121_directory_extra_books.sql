-- Read-only books pushed on their own beside the company directory, each optionally limited to some logins.
CREATE TABLE `directory_books` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`members` text,
	`rev` integer DEFAULT 0 NOT NULL,
	`stamp` text DEFAULT '' NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `directory_book_entries` (
	`book_id` text NOT NULL,
	`id` text NOT NULL,
	`name` text NOT NULL,
	`reading` text DEFAULT '' NOT NULL,
	`extension` text DEFAULT '' NOT NULL,
	`phone` text DEFAULT '' NOT NULL,
	`email` text DEFAULT '' NOT NULL,
	`kind` text DEFAULT 'person' NOT NULL,
	`body` text NOT NULL,
	`etag` text NOT NULL,
	`size` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `directory_book_entries_book_id_idx` ON `directory_book_entries` (`book_id`,`id`);
