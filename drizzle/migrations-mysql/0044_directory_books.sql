-- Company directory projected from an outside ledger (read-only CardDAV books); see the SQLite twin 0119_directory_books.
CREATE TABLE `directory_entries` (
	`id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`extension` varchar(191) NOT NULL DEFAULT '',
	`department_id` varchar(191) NOT NULL DEFAULT '',
	`phone` varchar(191) NOT NULL DEFAULT '',
	`email` varchar(191) NOT NULL DEFAULT '',
	`kind` varchar(191) NOT NULL DEFAULT 'person',
	`body` longtext NOT NULL,
	`etag` longtext NOT NULL,
	`size` int NOT NULL,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `directory_entries_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `directory_departments` (
	`id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `directory_departments_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `directory_state` (
	`id` varchar(191) NOT NULL,
	`rev` bigint NOT NULL DEFAULT 0,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `directory_state_id` PRIMARY KEY(`id`)
);
