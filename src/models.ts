import { join } from "node:path";
import { type Api, type AssistantMessage, type Context, type Model, type RetryPolicy, retryAssistantCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { refreshProviderSettings } from "./provider-settings.ts";
import { type Config, type LocalModel, MAX_OUTPUT_TOKENS } from "./config.ts";

/** Pi provider id under which `NANO_LOCAL_*` is registered. */
const LOCAL_PROVIDER = "nano-local";

/** The provider id the local model is registered under: the vault's role provider (provider-settings.ts) or our own. */
export function localProviderId(local: LocalModel): string {
	return local.vault ? "nano-vault-local" : LOCAL_PROVIDER;
}

export type ModelRole = "main" | "local";

/**
 * Prefer these OpenRouter upstream providers (`NANO_OPENROUTER_PROVIDERS`), in order. Any other provider
 * still serves the request if they are all unavailable. Left to itself OpenRouter spreads the first
 * requests of a run across providers, and each one starts with a cold prompt cache billed at the full
 * input price.
 */
export function withProviderOrder(config: Config, model: Model<Api>): Model<Api> {
	if (model.provider !== "openrouter" || config.openRouterProviders.length === 0) return model;
	const compat = (model.compat ?? {}) as { openRouterRouting?: object };
	return {
		...model,
		compat: { ...compat, openRouterRouting: { ...compat.openRouterRouting, order: config.openRouterProviders, allow_fallbacks: true } },
	} as Model<Api>;
}

/** The model with its reply ceiling lowered to MAX_OUTPUT_TOKENS. */
function capOutput(model: Model<Api>): Model<Api> {
	return model.maxTokens > MAX_OUTPUT_TOKENS ? { ...model, maxTokens: MAX_OUTPUT_TOKENS } : model;
}

/** The main model, with provider routing and the reply ceiling applied. */
export function getMainModel(config: Config, runtime: ModelRuntime): Model<Api> | undefined {
	const model = runtime.getModel(config.modelProvider, config.modelId);
	return model && capOutput(withProviderOrder(config, model));
}

/** The owner's background model when one is set (provider-settings.ts), for background work; otherwise undefined. */
export function getBackgroundModel(config: Config, runtime: ModelRuntime): Model<Api> | undefined {
	const model = config.background ? runtime.getModel(config.background.provider, config.background.modelId) : undefined;
	return model && capOutput(withProviderOrder(config, model));
}

/** The backoff for transient model errors (config.modelRetry), in Pi's terms. */
export function retryPolicy(config: Pick<Config, "modelRetry">): RetryPolicy {
	const { retries, baseMs } = config.modelRetry;
	return { enabled: retries > 0, maxRetries: retries, baseDelayMs: baseMs };
}

/**
 * One model call outside a session, retried with backoff on a transient error (429, 5xx, timeout) the way a
 * session retries its turns. Errors that will not clear on their own, such as an exhausted quota, fail at once.
 */
export function completeWithRetry(
	runtime: ModelRuntime,
	model: Model<Api>,
	context: Context,
	options: { maxTokens?: number; signal?: AbortSignal },
	policy: RetryPolicy | undefined,
): Promise<AssistantMessage> {
	return retryAssistantCall(() => runtime.completeSimple(model, context, options), policy, options.signal, {
		onRetryScheduled: (attempt, max, delayMs, error) =>
			console.error(`nano: ${model.id} call failed (${error.slice(0, 160)}); retry ${attempt}/${max} in ${Math.round(delayMs / 1000)}s`),
	});
}

/** One plain completion: a system prompt and user turns, with no tools or session. */
export async function completeText(
	runtime: ModelRuntime,
	model: Model<Api>,
	systemPrompt: string | undefined,
	userTurns: string[],
	options: { maxTokens?: number; signal?: AbortSignal },
	policy?: RetryPolicy,
): Promise<{ text: string; error?: string }> {
	const reply = await completeWithRetry(
		runtime,
		model,
		{ systemPrompt, messages: userTurns.map((content) => ({ role: "user" as const, content, timestamp: Date.now() })) },
		options,
		policy,
	);
	const text = reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
	return { text, error: reply.stopReason === "error" ? (reply.errorMessage ?? "model error") : undefined };
}

export async function createModelRuntime(config: Config): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(config.dataDir, "pi", "auth.json"),
		modelsPath: join(config.dataDir, "pi", "models.json"),
	});
	if (config.local) {
		const { modelId, baseUrl, contextWindow } = config.local;
		runtime.registerProvider(LOCAL_PROVIDER, {
			name: "Local",
			baseUrl,
			api: "openai-completions",
			// Resolved from the environment at request time; local servers without auth ignore the dummy value.
			apiKey: config.local.apiKey ? "$NANO_LOCAL_API_KEY" : "local",
			models: [
				{
					id: modelId,
					name: `Local ${modelId}`,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow,
					maxTokens: Math.min(8192, Math.floor(contextWindow / 4)),
				},
			],
		});
	}
	await refreshProviderSettings(config, runtime);
	return runtime;
}

/**
 * Which model a piece of work runs on. The one place the privacy rule lives:
 * - "local" work falls back to the main model when no local model is configured, and says so;
 * - private work never falls back. It runs locally or not at all, so private data cannot reach the cloud by accident.
 */
export function chooseModel(
	role: ModelRole,
	isPrivate: boolean,
	localConfigured: boolean,
): { use: ModelRole; note?: string } | { refuse: string } {
	if (role === "local" || isPrivate) {
		if (localConfigured) return { use: "local" };
		if (isPrivate) return { refuse: "This work is marked private and no local model is configured (NANO_LOCAL_MODEL), so it was not run rather than sent to the cloud model." };
		return { use: "main", note: "No local model is configured, so this ran on the main model." };
	}
	return { use: "main" };
}

export function resolveModel(
	config: Config,
	runtime: ModelRuntime,
	role: ModelRole,
	isPrivate: boolean,
): { model: Model<Api>; label: string; note?: string } {
	const choice = chooseModel(role, isPrivate, Boolean(config.local));
	if ("refuse" in choice) throw new Error(choice.refuse);
	const [provider, id] =
		choice.use === "local" && config.local ? [localProviderId(config.local), config.local.modelId] : [config.modelProvider, config.modelId];
	const found = runtime.getModel(provider, id);
	if (!found) throw new Error(`Unknown model ${provider}/${id}`);
	const model = capOutput(withProviderOrder(config, found));
	return { model, label: choice.use === "local" ? `local ${id}` : `${provider}/${id}`, note: choice.note };
}
