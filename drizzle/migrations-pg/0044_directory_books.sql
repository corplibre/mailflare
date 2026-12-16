-- Company directory projected from an outside ledger (read-only CardDAV books); see the SQLite twin 0119_directory_books.
CREATE TABLE "directory_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"extension" text DEFAULT '' NOT NULL,
	"department_id" text DEFAULT '' NOT NULL,
	"phone" text DEFAULT '' NOT NULL,
	"email" text DEFAULT '' NOT NULL,
	"kind" text DEFAULT 'person' NOT NULL,
	"body" text NOT NULL,
	"etag" text NOT NULL,
	"size" integer NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "directory_departments" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "directory_state" (
	"id" text PRIMARY KEY NOT NULL,
	"rev" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL
);
