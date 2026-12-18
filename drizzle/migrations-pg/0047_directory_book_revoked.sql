-- A login that lost a book keeps seeing it empty for a while, so its next sync clears the copies it holds; a closed book likewise.
ALTER TABLE "directory_books" ADD COLUMN "revoked" text;
--> statement-breakpoint
ALTER TABLE "directory_books" ADD COLUMN "closed_at" bigint;
