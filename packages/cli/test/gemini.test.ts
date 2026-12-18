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

	it('validates retries >= 0 and positive finite timeoutMs', () => {
		expect(() => geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', retries: -1 })).toThrow('Invalid retries (-1)');
		expect(() => geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', retries: 1.5 })).toThrow('Invalid retries (1.5)');
		expect(() => geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', timeoutMs: 0 })).toThrow('Invalid timeoutMs (0)');
		expect(() => geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', timeoutMs: -1 })).toThrow('Invalid timeoutMs (-1)');
		expect(() => geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', timeoutMs: Number.NaN })).toThrow('Invalid timeoutMs (NaN)');
		expect(() => geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', timeoutMs: Number.POSITIVE_INFINITY })).toThrow(
			'Invalid timeoutMs (Infinity)',
		);
	});

	it('retries transient 429/5xx with Retry-After clamped to 60s and retries network errors', async () => {
		const delays: number[] = [];
		const sleep = async (ms: number) => {
			delays.push(ms);
		};
		const fetch = vi
			.fn()
			.mockRejectedValueOnce(new Error('ECONNRESET'))
			.mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
			);

		const response = await geminiModel({
			model: 'gemini-3.8-flash',
			apiKey: 'k',
			retries: 2,
			fetch,
			sleep,
		}).generate(request);

		expect(response).toEqual({ output: { ok: true }, model: 'gemini-3.8-flash' });
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(delays).toEqual([2000, 60_000]);
	});

	it('does not parse negative numeric Retry-After values as future dates', async () => {
		const delays: number[] = [];
		const sleep = async (ms: number) => {
			delays.push(ms);
		};
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '-2099' } }))
			.mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': ' 0 ' } }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
			);

		const response = await geminiModel({
			model: 'gemini-3.8-flash',
			apiKey: 'k',
			retries: 2,
			fetch,
			sleep,
		}).generate(request);

		expect(response).toEqual({ output: { ok: true }, model: 'gemini-3.8-flash' });
		expect(delays).toEqual([2000, 4000]);
	});

	it('does not retry non-retryable 400 responses and reports descriptive JSON/empty errors', async () => {
		const sleep = vi.fn(async () => {});
		const bad400 = fakeFetch(400, { error: 'bad request' });
		await expect(
			geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', retries: 2, fetch: bad400, sleep }).generate(request),
		).rejects.toThrow('Gemini API 400 for gemini-3.8-flash');
		expect(bad400).toHaveBeenCalledOnce();
		expect(sleep).not.toHaveBeenCalled();

		for (const body of [null, [], 'ok']) {
			await expect(
				geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', fetch: fakeFetch(200, body) }).generate(request),
			).rejects.toThrow('Gemini returned invalid JSON response for gemini-3.8-flash.');
		}

		await expect(
			geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', fetch: fakeFetch(200, { choices: [] }) }).generate(request),
		).rejects.toThrow('Gemini returned no choices for gemini-3.8-flash');

		await expect(
			geminiModel({
				model: 'gemini-3.8-flash',
				apiKey: 'k',
				fetch: fakeFetch(200, { choices: [{ finish_reason: 'stop', message: { content: '   ' } }] }),
			}).generate(request),
		).rejects.toThrow('Gemini returned empty output for gemini-3.8-flash');

		await expect(
			geminiModel({
				model: 'gemini-3.8-flash',
				apiKey: 'k',
				fetch: fakeFetch(200, { choices: [{ finish_reason: 'stop', message: { content: 12345 } }] }),
			}).generate(request),
		).rejects.toThrow('Gemini returned empty output for gemini-3.8-flash');

		await expect(
			geminiModel({
				model: 'gemini-3.8-flash',
				apiKey: 'k',
				fetch: fakeFetch(200, { choices: [{ finish_reason: 'stop', message: { content: '{bad' } }] }),
			}).generate(request),
		).rejects.toThrow('Gemini returned invalid JSON for gemini-3.8-flash');
	});

	it('retries transport failures while reading a 200 response body, but not malformed JSON', async () => {
		const delays: number[] = [];
		const sleep = async (ms: number) => {
			delays.push(ms);
		};
		const brokenBody = new Response(
			new ReadableStream({
				start(controller) {
					controller.error(new TypeError('terminated'));
				},
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		);
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(brokenBody)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				}),
			);

		const response = await geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', retries: 1, fetch, sleep }).generate(request);
		expect(response).toEqual({ output: { ok: true }, model: 'gemini-3.8-flash' });
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(delays).toEqual([2000]);

		const exhausted = vi.fn(
			async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(new TypeError('socket hang up'));
						},
					}),
					{ status: 200 },
				),
		);
		await expect(geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', retries: 1, fetch: exhausted, sleep }).generate(request)).rejects.toThrow(
			'Gemini request failed for gemini-3.8-flash: socket hang up',
		);
		expect(exhausted).toHaveBeenCalledTimes(2);

		const malformed = vi.fn(async () => new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } }));
		await expect(geminiModel({ model: 'gemini-3.8-flash', apiKey: 'k', retries: 2, fetch: malformed, sleep }).generate(request)).rejects.toThrow(
			'Gemini returned invalid JSON response for gemini-3.8-flash',
		);
		expect(malformed).toHaveBeenCalledOnce();
	});
});
