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

export function scopeBucket(bucket: R2Bucket, prefix: string): R2Bucket {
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
			const object = await bucket.put(prefix + key, value, options);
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
		createMultipartUpload: (key: string, options?: R2MultipartOptions) => bucket.createMultipartUpload(prefix + key, options),
		resumeMultipartUpload: (key: string, uploadId: string) => bucket.resumeMultipartUpload(prefix + key, uploadId),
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
