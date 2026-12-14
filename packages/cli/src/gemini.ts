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
	/** Retries on transient 429/5xx responses. Default 3. */
	retries?: number;
	/** Optional hook called after each completed model call with latency and token usage. */
	onUsage?: (usage: GeminiUsage) => void;
	/** Injected for tests; defaults to global fetch. */
	fetch?: typeof globalThis.fetch;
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
}: GeminiModelOptions): ModelClient {
	if (!apiKey) {
		throw new Error('Missing GEMINI_API_KEY (or GRAFT_GEMINI_API_KEY / GOOGLE_API_KEY) for Gemini model.');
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

			let response: Response | undefined;
			let lastError = '';
			for (let attempt = 0; attempt <= retries; attempt++) {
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
					break;
				}
				lastError = await response.text().catch(() => '');
				if (!RETRYABLE_STATUS.has(response.status) || attempt === retries) {
					throw new Error(`Gemini API ${response.status} for ${model}: ${lastError.slice(0, 400)}`);
				}
				const retryAfter = Number(response.headers.get('retry-after'));
				const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt;
				await new Promise((resolve) => setTimeout(resolve, delayMs));
			}

			const payload = (await response!.json()) as OpenAIChatResponse;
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
			const text = choice.message?.content ?? '';
			if (!text.trim()) {
				throw new Error(`Gemini returned empty output for ${model}.`);
			}
			return { output: JSON.parse(text) as unknown, model: reportedModel };
		},
	};
}
