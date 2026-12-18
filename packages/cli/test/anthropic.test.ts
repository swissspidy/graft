import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { anthropicModel } from '../src/anthropic.ts';

function fakeClient(message: Record<string, unknown>) {
	const stream = vi.fn(() => ({ finalMessage: async () => message }));
	return { client: { beta: { messages: { stream } } } as never, stream };
}

const request = { purpose: 'ui' as const, system: 'SYSTEM', prompt: 'PROMPT', schema: { type: 'object' } };

describe('anthropicModel', () => {
	it('asks for structured output with a cached system prompt, fallbacks and usage reporting', async () => {
		const { client, stream } = fakeClient({
			model: 'claude-opus-5-5',
			stop_reason: 'end_turn',
			usage: { input_tokens: 50, cache_creation_input_tokens: 200, cache_read_input_tokens: 1250, output_tokens: 420 },
			content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"nodes":' }, { type: 'text', text: '[],"data":[]}' }],
		});
		const usages: unknown[] = [];
		const response = await anthropicModel({ client, onUsage: (u) => usages.push(u) }).generate(request);
		expect(response).toEqual({ output: { nodes: [], data: [] }, model: 'claude-opus-5-5' });
		expect(usages).toEqual([
			expect.objectContaining({ purpose: 'ui', model: 'claude-opus-5-5', inputTokens: 1500, outputTokens: 420, thoughtsTokens: null }),
		]);
		expect(stream).toHaveBeenCalledWith({
			model: 'claude-opus-5-5',
			max_tokens: 64000,
			betas: ['server-side-fallback-2026-07-01'],
			fallbacks: 'default',
			output_config: { effort: 'high', format: { type: 'json_schema', schema: { type: 'object' } } },
			system: [{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral' } }],
			messages: [{ role: 'user', content: 'PROMPT' }],
		});
	});

	it('turns refusals, truncation, and other non-end_turn stop reasons into errors', async () => {
		await expect(
			anthropicModel(fakeClient({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] })).generate(request),
		).rejects.toThrow('declined to compile this spec (cyber)');
		await expect(anthropicModel(fakeClient({ stop_reason: 'max_tokens', content: [] })).generate(request)).rejects.toThrow('ran out of output tokens');
		await expect(anthropicModel(fakeClient({ stop_reason: 'pause_turn', content: [] })).generate(request)).rejects.toThrow(
			'stopped early (pause_turn)',
		);
	});

	it('rejects empty text and invalid JSON with model context, falls back to requested model, and forwards timeoutMs', async () => {
		const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
		const fallback = fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":true}' }] });
		const res = await anthropicModel({ client: fallback.client, model: 'claude-test', timeoutMs: 12_345 }).generate(request);
		expect(res).toEqual({ output: { ok: true }, model: 'claude-test' });
		expect(fallback.stream).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-test' }), {
			timeout: 12_345,
			signal: expect.any(AbortSignal),
		});
		expect(clearSpy).toHaveBeenCalled();
		clearSpy.mockRestore();

		await expect(
			anthropicModel({ client: fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: '   ' }] }).client, model: 'claude-test' }).generate(request),
		).rejects.toThrow('Anthropic returned empty output for claude-test');

		await expect(
			anthropicModel({ client: fakeClient({ stop_reason: 'end_turn' }).client, model: 'claude-test' }).generate(request),
		).rejects.toThrow('Anthropic returned empty output for claude-test');

		await expect(
			anthropicModel({ client: fakeClient({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{bad' }] }).client, model: 'claude-test' }).generate(request),
		).rejects.toThrow('Anthropic returned invalid JSON for claude-test');
	});

	it('aborts a stream that stalls after response headers arrive when timeoutMs expires', async () => {
		const encoder = new TextEncoder();
		let finishTimer: ReturnType<typeof setTimeout> | undefined;
		const client = new Anthropic({
			apiKey: 'test-key',
			maxRetries: 0,
			fetch: async (_url, init) => {
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(
							encoder.encode(
								'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"claude-test","content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
							),
						);
						finishTimer = setTimeout(() => {
							controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
							controller.close();
						}, 2_000);
						init?.signal?.addEventListener('abort', () => {
							clearTimeout(finishTimer);
							controller.error(init.signal?.reason ?? new Error('aborted'));
						});
					},
					cancel() {
						clearTimeout(finishTimer);
					},
				});
				return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
			},
		});

		const started = Date.now();
		await expect(anthropicModel({ client, model: 'claude-test', timeoutMs: 60 }).generate(request)).rejects.toThrow(
			'Anthropic request timed out after 60ms for claude-test.',
		);
		expect(Date.now() - started).toBeLessThan(1_000);
		clearTimeout(finishTimer);
	});
});
