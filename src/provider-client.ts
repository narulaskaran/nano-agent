// The only transport for owner-configured providers. It cannot read their keys.
import http from "node:http";
import { existsSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";

// Keep in sync with VAULT_SOCKET in packs/vault/lib/paths.mjs.
export const PROVIDER_SOCKET = "/run/nano-vault/vault.sock";
export const providerSettingsAvailable = () => existsSync(PROVIDER_SOCKET);

export function providerFetch(path: string, body?: string, signal?: AbortSignal, socketPath = PROVIDER_SOCKET): Promise<Response> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				socketPath,
				path,
				method: body === undefined ? "GET" : "POST",
				headers: { "content-type": "application/json" },
				signal,
				timeout: 150_000,
			},
			(res) => {
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > 36 * 1024 * 1024) res.destroy(new Error("Provider response is too large"));
					else chunks.push(chunk);
				});
				res.on("error", reject);
				res.on("end", () =>
					resolve(
						new Response(Buffer.concat(chunks), {
							status: res.statusCode,
							headers: { "content-type": String(res.headers["content-type"] || "application/json") },
						}),
					),
				);
			},
		);
		req.on("error", () => reject(new Error("The provider service is unavailable")));
		req.on("timeout", () => req.destroy(new Error("Provider request timed out")));
		req.end(body);
	});
}

/** The request body as JSON text. Pi's Codex client compresses its body with zstd; the vault needs plain JSON. */
function jsonBody(init: RequestInit | undefined): string {
	const body = init?.body;
	if (typeof body === "string") return body;
	if (body instanceof Uint8Array && new Headers(init?.headers).get("content-encoding") === "zstd")
		return zstdDecompressSync(body).toString("utf8");
	throw new Error("Expected a JSON provider request");
}

export const roleFetch =
	(role: string, socketPath = PROVIDER_SOCKET): typeof fetch =>
	async (_url, init) =>
		providerFetch(`/providers/run/${role}`, jsonBody(init), init?.signal ?? undefined, socketPath);
