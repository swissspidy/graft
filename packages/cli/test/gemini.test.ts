import { describe, expect, it, vi } from 'vitest';
import { geminiModel, type GeminiUsage } from '../src/gemini.ts';

function fakeFetch(status: number, body: unknown) {
	return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
}

const request = { purpose: 'ui' as const, system: 'SYSTEM', prompt: 'PROMPT', schema: { type: 'object', additionalProperties: false } };

describe('geminiModel', () => {
	it('requests structured JSON via Bearer auth and reports token usage', async () => {
		const fetch = fakeFetch(200, {
			model: 'gemini-3.8-flash',
			choices: [{ finish_reason: 'stop', message: { content: '{"components":[]}' } }],
			usage: { prompt_tokens: 1200, completion_tokens: 340, total_tokens: 1620 },
		});
		const usages: GeminiUsage[] = [];
		const response = await geminiModel({
			model: 'gemini-3.8-flash',
			apiKey: 'test-key',
			fetch,
			onUsage: (u) => usages.push(u),
		}).generate(request);

		expect(response).toEqual({ output: { components: [] }, model: 'gemini-3.8-flash' });
		expect(fetch).toHaveBeenCalledOnce();
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
		expect((init.headers as Record<string, string>).authorization).toBe('Bearer test-key');
		expect(JSON.parse(init.body as string)).toEqual({
			model: 'gemini-3.8-flash',
			max_tokens: 65536,
			messages: [
				{ role: 'system', content: 'SYSTEM' },
				{ role: 'user', content: 'PROMPT' },
			],
			response_format: {
				type: 'json_schema',
				json_schema: {
					name: 'graft_ui',
					strict: true,
					schema: { type: 'object', additionalProperties: false },
				},
			},
		});
		expect(usages).toHaveLength(1);
		expect(usages[0]).toMatchObject({ purpose: 'ui', model: 'gemini-3.8-flash', inputTokens: 1200, outputTokens: 340, thoughtsTokens: 80 });
	});

	it('turns refusals, truncation and missing keys into errors', async () => {
		expect(() => geminiModel({ model: 'gemini-3.8-flash', apiKey: '' })).toThrow('Missing GEMINI_API_KEY');
		await expect(
			geminiModel({
				model: 'gemini-3.8-flash',
				apiKey: 'k',
				fetch: fakeFetch(200, { choices: [{ finish_reason: 'stop', message: { refusal: 'policy' } }] }),
			}).generate(request),
		).rejects.toThrow('declined to compile this spec (policy)');
		await expect(
			geminiModel({
				model: 'gemini-3.8-flash',
				apiKey: 'k',
				fetch: fakeFetch(200, { choices: [{ finish_reason: 'length', message: { content: '{' } }] }),
			}).generate(request),
		).rejects.toThrow('ran out of output tokens');
	});
});
