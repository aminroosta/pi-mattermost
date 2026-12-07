import { calculateCost, getDeclaredTools, getInitialSystemMessage, getSystemMessageText, normalizeContext, type Message, type Model, type Usage } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildSessionProjection, convertToLlm, getPackageDir } from "@earendil-works/pi-coding-agent";

// Pi exposes package roots to extensions, but not these serializer subpaths.
// Resolve the host dependency without installing a second copy of pi-ai.
const requireFromPi = createRequire(join(getPackageDir(), "package.json"));
const piAiDir = requireFromPi.resolve.paths("@earendil-works/pi-ai")
	?.map((root) => join(root, "@earendil-works/pi-ai"))
	.find((directory) => existsSync(join(directory, "package.json")));
if (!piAiDir) throw new Error("Cannot locate Pi's installed @earendil-works/pi-ai dependency");
const { createGrammarToolInputProperties } = requireFromPi(join(piAiDir, "dist/api/constrained-sampling.js")) as typeof import("@earendil-works/pi-ai/api/constrained-sampling");
const { convertResponsesMessages } = requireFromPi(join(piAiDir, "dist/api/openai-responses-shared.js")) as typeof import("@earendil-works/pi-ai/api/openai-responses-shared");

const EXTENSION_ID = "codex-compact";
const SUPPORTED = new Set(["openai:openai-responses", "openai-codex:openai-codex-responses"]);
const TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);
const NATIVE_SUMMARY = "OpenAI native compacted context is stored in this compaction entry.";

type Item = Record<string, unknown>;
type ResponsesPayload = Item & { model: string; input: Item[] };
type NativeDetails = {
	extension: typeof EXTENSION_ID;
	provider: string;
	api: string;
	model: string;
	baseUrl: string;
	compactedWindow: Item[];
};

function isRecord(value: unknown): value is Item {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isResponsesPayload(value: unknown): value is ResponsesPayload {
	return isRecord(value) && typeof value.model === "string" && Array.isArray(value.input);
}

function hasCompaction(window: unknown): window is Item[] {
	return Array.isArray(window) && window.every(isRecord) &&
		window.some((item) => item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0);
}

function nativeDetails(value: unknown): NativeDetails | undefined {
	if (
		isRecord(value) && value.extension === EXTENSION_ID &&
		typeof value.provider === "string" && typeof value.api === "string" &&
		typeof value.model === "string" && typeof value.baseUrl === "string" &&
		hasCompaction(value.compactedWindow)
	) return value as NativeDetails;
}

function latestNative(entries: readonly SessionEntry[]) {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "compaction") continue;
		const details = nativeDetails(entry.details);
		if (isRecord(entry.details) && entry.details.extension === EXTENSION_ID && !details) {
			throw new Error("The saved native compaction is invalid. Navigate to a branch before it.");
		}
		return details ? { details, index } : undefined;
	}
}

function runtime(ctx: ExtensionContext) {
	const model = ctx.model;
	if (!model || !SUPPORTED.has(`${model.provider}:${model.api}`)) return;
	return { model: model as Model<"openai-responses" | "openai-codex-responses">, baseUrl: model.baseUrl.replace(/\/+$/, "") };
}

type Runtime = NonNullable<ReturnType<typeof runtime>>;

function matches(details: NativeDetails, rt: Runtime) {
	return details.provider === rt.model.provider && details.api === rt.model.api &&
		details.model === rt.model.id && details.baseUrl === rt.baseUrl;
}

function branchContext(branch: readonly SessionEntry[], rt: Runtime, pi: ExtensionAPI) {
	let native = latestNative(branch);
	if (native && !matches(native.details, rt)) {
		throw new Error("Native compaction belongs to another model or endpoint. Switch back or start a new session.");
	}
	const projection = buildSessionProjection([...branch]);
	// The native window already represents everything before its entry. Apply Pi's
	// context edits to subsequent entries, and retain the prompt/tool checkpoint.
	const after = native ? new Set(branch.slice(native.index + 1).map((entry) => entry.id)) : undefined;
	const messages = after
		? [
			...projection.messages.slice(0, projection.messages[0]?.role === "system" ? 1 : 0),
			...projection.entries.filter((entry) => after.has(entry.sourceEntry.id)).flatMap((entry) => entry.messages),
		]
		: projection.messages;
	// Raw session checkpoints retain executable tools, including declarations Pi
	// hides at request time. Reapply codemode's visibility rule before serializing
	// them; getActiveTools() alone still includes those hidden, callable tools.
	const only = pi.getSettings().codemode?.mode === "only" && pi.getActiveTools().includes("codemode");
	if (!only) return { messages: convertToLlm(messages), native };
	const exposures = new Map(pi.getAllTools().map((tool) => [tool.name, tool.exposure]));
	const visible = (name: string) => name === "codemode" || (exposures.get(name) ?? "direct") !== "direct";
	const projected = messages.map((message) => {
		if (message.role !== "system") return message;
		return {
			...message,
			...(message.toolsAdded ? { toolsAdded: message.toolsAdded.filter((tool) => visible(tool.name)) } : {}),
			...(message.toolsRemoved ? { toolsRemoved: message.toolsRemoved.filter((tool) => visible(tool.name)) } : {}),
		};
	});
	if (native) {
		const compactedWindow = native.details.compactedWindow.flatMap((item) => {
			if ((item.type !== "additional_tools" && item.type !== "tool_search_output") || !Array.isArray(item.tools)) return [item];
			const tools = item.tools.filter((tool) => isRecord(tool) && typeof tool.name === "string" && visible(tool.name));
			return tools.length || item.type === "tool_search_output" ? [{ ...item, tools }] : [];
		});
		native = { ...native, details: { ...native.details, compactedWindow } };
	}
	return { messages: convertToLlm(projected), native };
}

function serialize(rt: Runtime, messages: Message[]) {
	const compat = rt.model.compat;
	return convertResponsesMessages(rt.model, normalizeContext({ messages }), TOOL_CALL_PROVIDERS, {
		includeSystemPrompt: false,
		grammarToolInputProperties: createGrammarToolInputProperties(getDeclaredTools(messages), compat?.supportsOpenAIGrammarTools ?? false),
		supportsMidConvoSystemMessages: compat?.supportsMidConvoSystemMessages ?? false,
		supportsAdditionalTools: compat?.supportsAdditionalTools ?? false,
		supportsToolSearch: compat?.supportsToolSearch ?? false,
		toolOptions: { strict: null, supportsStrictMode: compat?.supportsStrictMode ?? true, supportsOpenAIGrammarTools: compat?.supportsOpenAIGrammarTools ?? false },
	}) as unknown as Item[];
}

function redact(error: unknown) {
	const message = error instanceof Error ? error.message : "Unknown provider error";
	return message
		.replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
		.replace(/\bsk-[A-Za-z0-9_-]+/g, "[redacted]")
		.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]")
		.replace(/("encrypted_content"\s*:\s*")[^"]*/g, '$1[redacted]')
		.replace(/[\r\n\t]+/g, " ")
		.slice(0, 600);
}

function fail(ctx: ExtensionContext, error: unknown) {
	const message = `OpenAI native compaction failed: ${redact(error)}. Cancelled; no text-summary fallback.`;
	if (ctx.hasUI) ctx.ui.notify(message, "error");
	else console.error(message);
	return { cancel: true as const };
}

// Codex v2 returns one opaque item, not a complete compacted window. Retain
// recent user text (64k tokens at four UTF-8 bytes/token) and all prompt updates.
function retainedContext(history: Item[]) {
	let remaining = 64_000 * 4;
	const retained: Item[] = [];
	const tail = (text: string) => {
		const bytes = Buffer.from(text);
		let start = Math.max(0, bytes.length - remaining);
		while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
		const result = bytes.subarray(start);
		remaining -= result.length;
		return result.toString("utf8");
	};
	for (let index = history.length - 1; index >= 0; index--) {
		const item = history[index];
		if (item.role === "developer" || item.role === "system") retained.push(item);
		else if (item.role === "user" && remaining > 0) {
			const content = typeof item.content === "string" ? tail(item.content)
				: Array.isArray(item.content) ? [...item.content].reverse().flatMap((part) => {
					if (!isRecord(part) || part.type !== "input_text" || typeof part.text !== "string") return [part];
					const text = tail(part.text);
					return text ? [{ ...part, text }] : [];
				}).reverse() : item.content;
			retained.push({ ...item, content });
		}
	}
	return retained.reverse();
}

async function compactCodex(ctx: ExtensionContext, rt: Runtime, context: ReturnType<typeof branchContext>, instructions: string, signal: AbortSignal) {
	let history: Item[] = [];
	let completed = false;
	let status: number | undefined;
	const items = new Map<string, Item>();
	const collect = (item: unknown) => {
		if (!isRecord(item) || item.type !== "compaction") return;
		items.set(typeof item.id === "string" ? item.id : JSON.stringify(item), structuredClone(item));
	};
	// Reuse Pi's authentication, serializer, SSE parser, and usage accounting.
	// /codex/responses/compact is gone; v2 compacts through normal Responses.
	const response = await ctx.modelRegistry.complete(rt.model as Model<"openai-codex-responses">, { messages: context.messages }, {
		transport: "sse",
		signal,
		sessionId: ctx.sessionManager.getSessionId(),
		headers: { "x-codex-beta-features": "remote_compaction_v2" },
		onPayload: (payload) => {
			if (!isResponsesPayload(payload)) throw new Error("Unexpected Codex Responses payload");
			history = [...(context.native?.details.compactedWindow ?? []), ...payload.input];
			return { ...payload, instructions, input: [...history, { type: "compaction_trigger" }] };
		},
		onResponse: (response) => { status = response.status; },
		onProviderStreamEvent: (event) => {
			if (!isRecord(event)) return;
			if (event.type === "response.output_item.done") collect(event.item);
			if (event.type === "response.completed" || event.type === "response.done") {
				const response = isRecord(event.response) ? event.response : undefined;
				completed = !response?.status || response.status === "completed";
				if (Array.isArray(response?.output)) response.output.forEach(collect);
			}
		},
	});
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		throw new Error(`${status ? `HTTP ${status}: ` : ""}${response.errorMessage || response.stopReason}`);
	}
	const output = [...items.values()];
	if (!completed || output.length !== 1 || !hasCompaction(output)) {
		throw new Error("Codex did not complete with exactly one encrypted compaction item");
	}
	return { window: [...retainedContext(history), ...output], usage: response.usage };
}

async function compactOpenAI(ctx: ExtensionContext, rt: Runtime, context: ReturnType<typeof branchContext>, instructions: string, signal: AbortSignal) {
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(rt.model);
	if (!auth.ok) throw new Error(auth.error);
	if (!auth.apiKey) throw new Error("OpenAI credentials are unavailable");
	const baseUrl = (auth.baseUrl ?? rt.baseUrl).replace(/\/+$/, "");
	const url = baseUrl.endsWith("/responses") ? `${baseUrl}/compact` : `${baseUrl}/responses/compact`;
	const headers = new Headers();
	for (const source of [rt.model.headers, auth.headers]) {
		for (const [name, value] of Object.entries(source ?? {})) {
			if (value === null) headers.delete(name);
			else headers.set(name, value);
		}
	}
	headers.set("authorization", `Bearer ${auth.apiKey}`);
	headers.set("content-type", "application/json");
	headers.set("accept", "application/json");
	const response = await fetch(url, {
		method: "POST", headers, signal,
		body: JSON.stringify({
			model: rt.model.id, instructions,
			input: [...(context.native?.details.compactedWindow ?? []), ...serialize(rt, context.messages)],
		}),
	});
	let json: unknown;
	try { json = await response.json(); } catch { throw new Error(`HTTP ${response.status}: invalid JSON response`); }
	if (!response.ok) {
		const error = isRecord(json) && isRecord(json.error) ? json.error : undefined;
		throw new Error(`HTTP ${response.status}: ${typeof error?.message === "string" ? error.message.replaceAll(auth.apiKey, "[redacted]") : response.statusText}`);
	}
	if (!isRecord(json) || !hasCompaction(json.output)) throw new Error("OpenAI returned no encrypted compaction item");
	// Unlike Codex v2, the standalone endpoint returns the complete canonical window.
	let usage: Usage | undefined;
	if (isRecord(json.usage) && typeof json.usage.input_tokens === "number" && typeof json.usage.output_tokens === "number") {
		const cached = isRecord(json.usage.input_tokens_details) && typeof json.usage.input_tokens_details.cached_tokens === "number" ? json.usage.input_tokens_details.cached_tokens : 0;
		usage = { input: Math.max(0, json.usage.input_tokens - cached), output: json.usage.output_tokens, cacheRead: cached, cacheWrite: 0, totalTokens: json.usage.input_tokens + json.usage.output_tokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		calculateCost(rt.model, usage);
	}
	return { window: json.output, usage };
}

export default function (pi: ExtensionAPI) {
	pi.on("session_before_compact", async (event, ctx) => {
		const rt = runtime(ctx);
		if (!rt) return;
		if (event.signal.aborted) return { cancel: true };
		try {
			const context = branchContext(event.branchEntries, rt, pi);
			const initial = getInitialSystemMessage(context.messages);
			const prompt = initial ? getSystemMessageText(initial) : ctx.getSystemPrompt();
			const custom = event.customInstructions?.trim();
			const instructions = custom ? `${prompt}\n\nAdditional user guidance for this compaction:\n${custom}` : prompt;
			const result = rt.model.api === "openai-codex-responses"
				? await compactCodex(ctx, rt, context, instructions, event.signal)
				: await compactOpenAI(ctx, rt, context, instructions, event.signal);
			if (event.signal.aborted) return { cancel: true };
			return {
				compaction: {
					summary: NATIVE_SUMMARY,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					usage: result.usage,
					details: {
						extension: EXTENSION_ID, provider: rt.model.provider, api: rt.model.api,
						model: rt.model.id, baseUrl: rt.baseUrl, compactedWindow: result.window,
					} satisfies NativeDetails,
				},
			};
		} catch (error) {
			return event.signal.aborted ? { cancel: true } : fail(ctx, error);
		}
	});

	pi.on("before_provider_request", (event, ctx) => {
		try {
			const branch = ctx.sessionManager.getBranch();
			const native = latestNative(branch);
			if (!native) return;
			const rt = runtime(ctx);
			if (!rt || !matches(native.details, rt)) {
				throw new Error("Native compaction belongs to another model or endpoint. Switch back or start a new session.");
			}
			if (!isResponsesPayload(event.payload) || event.payload.model !== rt.model.id) return;
			const context = branchContext(branch, rt, pi);
			// Public Responses carries its leading prompt in input; Codex uses instructions.
			const leading: Item[] = [];
			if (rt.model.api === "openai-responses") {
				for (const item of event.payload.input) {
					if (item.role !== "developer" && item.role !== "system") break;
					leading.push(item);
				}
			}
			return {
				...event.payload,
				input: [...leading, ...context.native!.details.compactedWindow, ...serialize(rt, context.messages)],
			};
		} catch (error) {
			// Pi catches hook exceptions and would otherwise send the display marker
			// without the checkpoint. Abort the run instead of losing opaque history.
			ctx.abort();
			fail(ctx, error);
		}
	});

	// A model-specific encrypted checkpoint cannot be replaced by the display marker.
	let restoringModel = false;
	async function restoreCheckpointModel(ctx: ExtensionContext) {
		if (restoringModel) return;
		const native = latestNative(ctx.sessionManager.getBranch());
		const rt = runtime(ctx);
		if (!native || (rt && matches(native.details, rt))) return;
		const model = ctx.modelRegistry.find(native.details.provider, native.details.model);
		if (!model || model.baseUrl.replace(/\/+$/, "") !== native.details.baseUrl) {
			fail(ctx, new Error("The native checkpoint's model or endpoint is unavailable"));
			return;
		}
		restoringModel = true;
		try {
			if (!await pi.setModel(model)) throw new Error("Could not restore the checkpoint's model");
			ctx.ui.notify("Native compaction is model-specific. Start a new session or navigate before the compaction to switch models.", "warning");
		} catch (error) {
			fail(ctx, error);
		} finally {
			restoringModel = false;
		}
	}
	pi.on("model_select", (_event, ctx) => restoreCheckpointModel(ctx));
	pi.on("session_start", (_event, ctx) => restoreCheckpointModel(ctx));
	pi.on("session_tree", (_event, ctx) => restoreCheckpointModel(ctx));
}
