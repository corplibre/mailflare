import type { QueryResult, SqlExecutor } from "@/db/drivers/types";
import type { TenantDb } from "./tenant-db";

interface Rpc {
	query(sql: string, params: unknown[], mode: "array" | "object"): Promise<QueryResult>;
	batch(statements: Array<{ sql: string; params: unknown[]; mode: "array" | "object" }>): Promise<QueryResult[]>;
}

/**
 * Worker-side `SqlExecutor` for one tenant's Durable Object. A transaction cannot stay open across RPC
 * calls, so there is no `transaction`; `batch` runs inside the object and is atomic, as on D1.
 */
export function tenantExecutor(stub: DurableObjectStub<TenantDb>): SqlExecutor {
	// Rows are plain data; Durable Object RPC typing cannot express `unknown`, so the calls are typed by hand.
	const rpc = stub as unknown as Rpc;
	return {
		dialect: "sqlite",
		async query(sql, params, mode) {
			const result = await rpc.query(sql, params, mode);
			return { ...result, rows: result.rows.map((row) => fromStorage(row, mode)) };
		},
		async batch(statements) {
			const results = await rpc.batch(statements);
			return results.map((result, index) => ({ ...result, rows: result.rows.map((row) => fromStorage(row, statements[index].mode)) }));
		},
	};
}

/** BLOBs come back as ArrayBuffers; the SQLite drivers hand out Uint8Arrays. */
function fromStorage(row: unknown, mode: "array" | "object"): unknown {
	const bytes = (value: unknown) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value);
	if (mode === "array") return (row as unknown[]).map(bytes);
	return Object.fromEntries(Object.entries(row as Record<string, unknown>).map(([key, value]) => [key, bytes(value)]));
}
