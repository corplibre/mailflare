-- Read-only books pushed on their own beside the company directory, each optionally limited to some logins.
CREATE TABLE `directory_books` (
	`id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`members` longtext,
	`rev` bigint NOT NULL DEFAULT 0,
	`stamp` varchar(191) NOT NULL DEFAULT '',
	`updated_at` bigint NOT NULL,
	CONSTRAINT `directory_books_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `directory_book_entries` (
	`book_id` varchar(191) NOT NULL,
	`id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`reading` varchar(191) NOT NULL DEFAULT '',
	`extension` varchar(191) NOT NULL DEFAULT '',
	`phone` varchar(191) NOT NULL DEFAULT '',
	`email` varchar(191) NOT NULL DEFAULT '',
	`kind` varchar(191) NOT NULL DEFAULT 'person',
	`body` longtext NOT NULL,
	`etag` longtext NOT NULL,
	`size` int NOT NULL,
	`updated_at` bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `directory_book_entries_book_id_idx` ON `directory_book_entries` (`book_id`,`id`);
