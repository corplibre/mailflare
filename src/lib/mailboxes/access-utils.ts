import type { AppDatabase } from "@/db";

/** Shared mailboxes need no licence in this fork. The other licensed features keep their checks. */
export async function isTeamMailboxSharingEnabled(_db: AppDatabase): Promise<boolean> {
	return true;
}
