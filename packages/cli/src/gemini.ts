import type { ModelClient, ModelRequest } from '@swissspidy/graft-core';

export interface GeminiUsage {
	purpose: ModelRequest['purpose'];
	model: string;
	elapsedMs: number;
	inputTokens: number;
	outputTokens: number;
	thoughtsTokens: number;
}

export interface GeminiModelOptions {
	model: string;
	apiKey?: string;
	baseUrl?: string;
	/** Per-request timeout in milliseconds. Default 5 minutes. */
	timeoutMs?: number;
	/** Retries on transient network or 429/5xx responses. Default 3. */
	retries?: number;
	/** Optional hook called after each completed model call with latency and token usage. */
	onUsage?: (usage: GeminiUsage) => void;
	/** Injected for tests; defaults to global fetch. */
	fetch?: typeof globalThis.fetch;
	/** Injected for tests; defaults to setTimeout. */
	sleep?: (ms: number) => Promise<void>;
}

interface OpenAIChatResponse {
	model?: string;
	choices?: Array<{
		finish_reason?: string;
		message?: {
			content?: string | null;
			refusal?: string | null;
		};
	}>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
		completion_tokens_details?: { reasoning_tokens?: number };
	};
}

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 60_000;

function parseRetryAfterMs(header: string | null): number | undefined {
	if (!header) {
		return undefined;
	}
	const trimmed = header.trim();
	if (!trimmed) {
		return undefined;
	}
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds)) {
		return seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : undefined;
	}
	const dateMs = Date.parse(trimmed);
	if (Number.isFinite(dateMs)) {
		const delta = dateMs - Date.now();
		if (delta > 0) {
			return Math.min(delta, MAX_RETRY_AFTER_MS);
		}
	}
	return undefined;
}

/**
 * The compiler's model on Gemini's OpenAI-compatible chat completions endpoint.
 * Uses Bearer authentication and strict json_schema structured outputs.
 */
export function geminiModel({
	model,
	apiKey = process.env.GRAFT_GEMINI_API_KEY ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY,
	baseUrl = DEFAULT_BASE_URL,
	timeoutMs = 300_000,
	retries = 3,
	onUsage,
	fetch: fetchFn = globalThis.fetch,
	sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}: GeminiModelOptions): ModelClient {
	if (!apiKey) {
		throw new Error('Missing GEMINI_API_KEY (or GRAFT_GEMINI_API_KEY / GOOGLE_API_KEY) for Gemini model.');
	}
	if (!Number.isInteger(retries) || retries < 0) {
		throw new Error(`Invalid retries (${retries}): expected a non-negative integer.`);
	}
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error(`Invalid timeoutMs (${timeoutMs}): expected a positive finite number.`);
	}
	const endpoint = `${baseUrl.replace(/\/$/, '')}/chat/completions`;

	return {
		async generate({ purpose, system, prompt, schema }) {
			const started = Date.now();
			const body = JSON.stringify({
				model,
				max_tokens: 65536,
				messages: [
					{ role: 'system', content: system },
					{ role: 'user', content: prompt },
				],
				response_format: {
					type: 'json_schema',
					json_schema: {
						name: `graft_${purpose}`,
						strict: true,
						schema,
					},
				},
			});

			let responseText: string | undefined;
			for (let attempt = 0; attempt <= retries; attempt++) {
				let response: Response;
				try {
					response = await fetchFn(endpoint, {
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							authorization: `Bearer ${apiKey}`,
						},
						body,
						signal: AbortSignal.timeout(timeoutMs),
					});
					if (response.ok) {
						responseText = await response.text();
						break;
					}
				} catch (error) {
					if (attempt === retries) {
						throw new Error(`Gemini request failed for ${model}: ${error instanceof Error ? error.message : String(error)}`);
					}
					await sleep(Math.min(2000 * 2 ** attempt, MAX_RETRY_AFTER_MS));
					continue;
				}
				const lastError = await response.text().catch(() => '');
				if (!RETRYABLE_STATUS.has(response.status) || attempt === retries) {
					throw new Error(`Gemini API ${response.status} for ${model}: ${lastError.slice(0, 400)}`);
				}
				const delayMs = parseRetryAfterMs(response.headers.get('retry-after')) ?? Math.min(2000 * 2 ** attempt, MAX_RETRY_AFTER_MS);
				await sleep(delayMs);
			}

			let rawPayload: unknown;
			try {
				rawPayload = JSON.parse(responseText!);
			} catch (error) {
				throw new Error(`Gemini returned invalid JSON response for ${model}: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
				throw new Error(`Gemini returned invalid JSON response for ${model}.`);
			}
			const payload = rawPayload as OpenAIChatResponse;
			const elapsedMs = Date.now() - started;
			const reportedModel = payload.model ?? model;
			const inputTokens = payload.usage?.prompt_tokens ?? 0;
			const outputTokens = payload.usage?.completion_tokens ?? 0;
			const thoughtsTokens =
				payload.usage?.completion_tokens_details?.reasoning_tokens ??
				Math.max(0, (payload.usage?.total_tokens ?? 0) - inputTokens - outputTokens);
			onUsage?.({
				purpose,
				model: reportedModel,
				elapsedMs,
				inputTokens,
				outputTokens,
				thoughtsTokens,
			});

			const choice = payload.choices?.[0];
			if (!choice) {
				throw new Error(`Gemini returned no choices for ${model}.`);
			}
			if (choice.message?.refusal) {
				throw new Error(`The model declined to compile this spec (${choice.message.refusal}).`);
			}
			if (choice.finish_reason === 'length') {
				throw new Error('The model ran out of output tokens before finishing the build.');
			}
			if (choice.finish_reason && choice.finish_reason !== 'stop') {
				throw new Error(`The model stopped early (${choice.finish_reason}).`);
			}
			const text = typeof choice.message?.content === 'string' ? choice.message.content : '';
			if (!text.trim()) {
				throw new Error(`Gemini returned empty output for ${model}.`);
			}
			let output: unknown;
			try {
				output = JSON.parse(text) as unknown;
			} catch (error) {
				throw new Error(`Gemini returned invalid JSON for ${reportedModel}: ${error instanceof Error ? error.message : String(error)}`);
			}
			return { output, model: reportedModel };
		},
	};
}
