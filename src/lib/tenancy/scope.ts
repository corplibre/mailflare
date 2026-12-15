/**
 * Each tenant's own slice of the shared bindings: R2 keys under `t/<id>/`, Durable Object names under
 * `<id>:`, queue messages stamped with the tenant, and outbound mail limited to the tenant's domains.
 */
export const TENANT_QUEUE_FIELD = "__tenantId";
export const TENANT_HEADER = "X-Mailflare-Tenant";

/** An R2 object whose `key` is shown without the tenant prefix. */
function unprefixed<T extends object>(object: T, prefix: string): T {
	return new Proxy(object, {
		get(target, property) {
			const value = Reflect.get(target, property);
			if (property === "key" && typeof value === "string") return value.startsWith(prefix) ? value.slice(prefix.length) : value;
			return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
		},
	});
}

/** A tenant's storage allowance: `require` refuses a write that does not fit, `add` counts one that happened. */
export type BucketQuota = {
	require(incoming: number): Promise<void>;
	add(bytes: number): Promise<void>;
	/** A part of an unfinished upload, and its removal once the upload completes or is abandoned. */
	part(uploadId: string, part: number, bytes: number): Promise<void>;
	settle(uploadId: string): Promise<void>;
};

const knownSize = (value: unknown): number => {
	if (typeof value === "string") return new TextEncoder().encode(value).length;
	const sized = value as { byteLength?: number; size?: number } | null | undefined;
	return sized?.byteLength ?? sized?.size ?? 0; // a stream's length is only known once it is stored
};

/** `streamBytes` is the request's Content-Length: the app passes a part's body straight on as a stream. */
export function scopeBucket(bucket: R2Bucket, prefix: string, quota?: BucketQuota, streamBytes = 0): R2Bucket {
	const counted = (upload: R2MultipartUpload) => ({
		key: upload.key.startsWith(prefix) ? upload.key.slice(prefix.length) : upload.key,
		uploadId: upload.uploadId,
		async uploadPart(...args: Parameters<R2MultipartUpload["uploadPart"]>) {
			const bytes = knownSize(args[1]) || streamBytes;
			await quota?.require(bytes);
			const part = await upload.uploadPart(...args);
			await quota?.part(upload.uploadId, args[0], bytes);
			return part;
		},
		async complete(parts: R2UploadedPart[]) {
			const object = await upload.complete(parts);
			await quota?.add(object.size);
			await quota?.settle(upload.uploadId);
			return unprefixed(object, prefix);
		},
		async abort() {
			await upload.abort();
			await quota?.settle(upload.uploadId);
		},
	}) as unknown as R2MultipartUpload;
	return {
		async get(key: string, options?: R2GetOptions) {
			const object = await bucket.get(prefix + key, options);
			return object && unprefixed(object, prefix);
		},
		async head(key: string) {
			const object = await bucket.head(prefix + key);
			return object && unprefixed(object, prefix);
		},
		async put(key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) {
			await quota?.require(knownSize(value));
			const object = await bucket.put(prefix + key, value, options);
			if (object) await quota?.add(object.size);
			return object && unprefixed(object, prefix);
		},
		delete: (key: string | string[]) => bucket.delete(Array.isArray(key) ? key.map((item) => prefix + item) : prefix + key),
		async list(options?: R2ListOptions) {
			const result = await bucket.list({ ...options, prefix: prefix + (options?.prefix ?? ""), ...(options?.startAfter ? { startAfter: prefix + options.startAfter } : {}) });
			return {
				...result,
				objects: result.objects.map((object) => unprefixed(object, prefix)),
				delimitedPrefixes: (result.delimitedPrefixes ?? []).map((item) => item.slice(prefix.length)),
			};
		},
		async createMultipartUpload(key: string, options?: R2MultipartOptions) {
			await quota?.require(0);
			return counted(await bucket.createMultipartUpload(prefix + key, options));
		},
		resumeMultipartUpload: (key: string, uploadId: string) => counted(bucket.resumeMultipartUpload(prefix + key, uploadId)),
	} as unknown as R2Bucket;
}

export function scopeQueue(queue: Queue, tenantId: string): Queue {
	const stamp = (body: unknown) => {
		if (!body || typeof body !== "object") throw new Error("A tenant queue message must be an object");
		return { ...body, [TENANT_QUEUE_FIELD]: tenantId };
	};
	return {
		send: (body: unknown, options?: QueueSendOptions) => queue.send(stamp(body), options),
		sendBatch: (messages: Iterable<MessageSendRequest>, options?: QueueSendBatchOptions) =>
			queue.sendBatch([...messages].map((message) => ({ ...message, body: stamp(message.body) })), options),
	} as unknown as Queue;
}

export function scopeNamespace(namespace: DurableObjectNamespace, tenantId: string): DurableObjectNamespace {
	return {
		getByName(name: string) {
			const stub = namespace.getByName(`${tenantId}:${name}`);
			return {
				// The object learns its tenant from this header; a value the client sent is overwritten.
				fetch(input: RequestInfo, init?: RequestInit) {
					const request = new Request(input, init);
					request.headers.set(TENANT_HEADER, tenantId);
					return stub.fetch(request);
				},
			};
		},
	} as unknown as DurableObjectNamespace;
}

function senderDomain(from: unknown): string {
	const value = typeof from === "string" ? from : (from as { email?: string } | undefined)?.email ?? "";
	const address = /<([^<>]*)>\s*$/.exec(value)?.[1] ?? value;
	return address.slice(address.lastIndexOf("@") + 1).trim().toLowerCase();
}

/**
 * The mail binding is the platform's, so it must not send as a domain another tenant holds, nor let one
 * tenant spend the reputation all of them share: `reserve` counts the recipients and may refuse.
 */
export function scopeEmail(email: SendEmail, domains: readonly string[], reserve: (recipients: number) => Promise<boolean>): SendEmail {
	return {
		async send(message: { from: unknown; to?: unknown; cc?: unknown; bcc?: unknown }) {
			if (!domains.includes(senderDomain(message.from))) throw new Error("This sender domain is not assigned to this workspace");
			const recipients = [message.to, message.cc, message.bcc].flat().filter(Boolean).length;
			if (!(await reserve(Math.max(1, recipients)))) throw new Error("This workspace has reached today's sending limit");
			// Called as a method: a binding is an RPC stub, whose functions cannot be `.call`ed.
			return (email as unknown as { send(value: unknown): Promise<EmailSendResult> }).send(message);
		},
	} as unknown as SendEmail;
}

/** The limiter bindings are the platform's: one tenant's traffic must not spend another's budget. */
export function scopeRateLimiter(limiter: RateLimit, tenantId: string): RateLimit {
	return { limit: ({ key }: { key: string }) => limiter.limit({ key: `${tenantId}:${key}` }) } as RateLimit;
}

/** How long a suspended tenant's queued work waits before it is looked at again. */
const HELD_DELAY_SECONDS = 3600;

/**
 * Retrying would dead-letter a suspended tenant's mail after about an hour. Sending a fresh copy instead
 * holds it for as long as the suspension lasts.
 */
export async function holdMessage(queues: Record<"inbound" | "outbound" | "agent", Queue | undefined>, queueName: string, message: Message, delaySeconds = HELD_DELAY_SECONDS): Promise<void> {
	const kind = (["inbound", "outbound", "agent"] as const).find((name) => queueName.endsWith(`-${name}`));
	const queue = kind && queues[kind];
	if (!queue) return message.retry({ delaySeconds: 300 });
	await queue.send(message.body, { delaySeconds });
	message.ack();
}
