import Anthropic from '@anthropic-ai/sdk';
import type { ModelClient, ModelRequest } from '@swissspidy/graft-core';

export interface AnthropicUsage {
	purpose: ModelRequest['purpose'];
	model: string;
	elapsedMs: number;
	inputTokens: number | null;
	outputTokens: number | null;
	thoughtsTokens: number | null;
}

export interface AnthropicModelOptions {
	model?: string;
	effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
	/** Per-request timeout in milliseconds. */
	timeoutMs?: number;
	/** Optional hook called after each completed model call with latency and token usage. */
	onUsage?: (usage: AnthropicUsage) => void;
	/** Injected for tests; a default client reads credentials from the environment. */
	client?: Pick<Anthropic, 'beta'>;
}

export const DEFAULT_MODEL = 'claude-opus-5-5';

/**
 * The compiler's model on the Claude API. Structured outputs keep every
 * response to the compiler's schema; the system prompt (surface and
 * vocabulary) is cached across attempts; refusals fall back server-side to
 * another model, and a final refusal or truncation is an error rather than
 * half an answer.
 */
export function anthropicModel({ model = DEFAULT_MODEL, effort = 'high', timeoutMs, onUsage, client }: AnthropicModelOptions = {}): ModelClient {
	const api = client ?? new Anthropic(timeoutMs !== undefined ? { timeout: timeoutMs } : undefined);
	return {
		async generate({ purpose, system, prompt, schema }) {
			const started = Date.now();
			const params = {
				model,
				max_tokens: 64000,
				betas: ['server-side-fallback-2026-07-01'],
				fallbacks: 'default' as const,
				output_config: { effort, format: { type: 'json_schema' as const, schema } },
				system: [{ type: 'text' as const, text: system, cache_control: { type: 'ephemeral' as const } }],
				messages: [{ role: 'user' as const, content: prompt }],
			};
			// The SDK clears its request timeout once response headers arrive, so
			// keep an abort timer active until finalMessage() settles.
			const controller = timeoutMs !== undefined ? new AbortController() : undefined;
			const timer =
				controller && timeoutMs !== undefined
					? setTimeout(() => controller.abort(new DOMException(`Anthropic request timed out after ${timeoutMs}ms.`, 'TimeoutError')), timeoutMs)
					: undefined;
			let message: Anthropic.Beta.BetaMessage;
			try {
				const stream =
					controller && timeoutMs !== undefined
						? api.beta.messages.stream(params, { timeout: timeoutMs, signal: controller.signal })
						: api.beta.messages.stream(params);
				message = await stream.finalMessage();
			} catch (error) {
				if (controller?.signal.aborted) {
					throw new Error(`Anthropic request timed out after ${timeoutMs}ms for ${model}.`, { cause: error });
				}
				throw error;
			} finally {
				if (timer !== undefined) {
					clearTimeout(timer);
				}
			}
			const reportedModel = message.model ?? model;
			const usage = (
				message as {
					usage?: {
						input_tokens?: number;
						cache_creation_input_tokens?: number | null;
						cache_read_input_tokens?: number | null;
						output_tokens?: number;
					};
				}
			).usage;
			const inputTokens =
				typeof usage?.input_tokens === 'number'
					? usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
					: null;
			onUsage?.({
				purpose,
				model: reportedModel,
				elapsedMs: Date.now() - started,
				inputTokens,
				outputTokens: typeof usage?.output_tokens === 'number' ? usage.output_tokens : null,
				thoughtsTokens: null,
			});
			if (message.stop_reason === 'refusal') {
				throw new Error(`The model declined to compile this spec (${message.stop_details?.category ?? 'no category'}).`);
			}
			if (message.stop_reason === 'max_tokens') {
				throw new Error('The model ran out of output tokens before finishing the build.');
			}
			if (message.stop_reason && message.stop_reason !== 'end_turn') {
				throw new Error(`The model stopped early (${message.stop_reason}).`);
			}
			const text = (message.content ?? [])
				.filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
				.map((block) => block.text)
				.join('');
			if (!text.trim()) {
				throw new Error(`Anthropic returned empty output for ${reportedModel}.`);
			}
			let output: unknown;
			try {
				output = JSON.parse(text) as unknown;
			} catch (error) {
				throw new Error(`Anthropic returned invalid JSON for ${reportedModel}: ${error instanceof Error ? error.message : String(error)}`);
			}
			return { output, model: reportedModel };
		},
	};
}
