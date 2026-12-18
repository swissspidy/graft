// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Surface } from '@swissspidy/graft-core';
import surfaceJson from '../../plugin/surfaces/7.1.json' with { type: 'json' };
import { Authoring, extractRestError, TEMPLATE } from '../src/client/authoring.tsx';
import { AdvancedSettings } from '../src/client/advanced-settings.tsx';
import { SpecEditor, tokenizeSpecLines } from '../src/client/spec-editor.tsx';

const minimalSurface = surfaceJson as unknown as Surface;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(node: React.ReactElement) {
	container = document.createElement('div');
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(node);
	});
	return container;
}

afterEach(() => {
	if (root) {
		act(() => {
			root!.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
});

describe('tokenizeSpecLines', () => {
	it('highlights YAML frontmatter, Markdown headings, and criterion anchors', () => {
		const lines = tokenizeSpecLines(TEMPLATE);
		expect(lines[0]).toEqual([{ kind: 'delimiter', text: '---' }]);
		expect(lines[1]?.some((t) => t.kind === 'key' && t.text === 'graft')).toBe(true);
		expect(lines[1]?.some((t) => t.kind === 'number' && t.text === '1')).toBe(true);
		const headingLine = lines.find((l) => l.some((t) => t.kind === 'heading'));
		expect(headingLine?.[0]?.text).toBe('# What it does');
		const criterionLine = lines.find((l) => l.some((t) => t.kind === 'criterion'));
		expect(criterionLine?.find((t) => t.kind === 'criterion')?.text).toBe('{#first-behavior}');
	});
	it('highlights YAML comments and stays linear on long whitespace runs and escaped quotes', () => {
		const spec = `---\ntitle: a${' '.repeat(20000)}\nnote: "${'\\"'.repeat(2000)}\ninline: foo  # trailing comment\n---\n`;
		const start = performance.now();
		const lines = tokenizeSpecLines(spec);
		expect(performance.now() - start).toBeLessThan(100);
		expect(lines[3]?.some((t) => t.kind === 'comment' && t.text === '  # trailing comment')).toBe(true);
	});
});

describe('extractRestError', () => {
	it('extracts message from a JSON Response even on 502', async () => {
		const res = new Response(
			JSON.stringify({
				code: 'prompt_invalid_argument',
				message: 'No models found that support text_generation for this prompt.',
				data: { status: 502 },
			}),
			{ status: 502, headers: { 'Content-Type': 'application/json' } },
		);
		expect(await extractRestError(res, 'Fallback')).toBe('No models found that support text_generation for this prompt.');
	});

	it('extracts JSON message even when prefixed with PHP warning text', async () => {
		const res = new Response(
			'<br /><b>Warning</b>: something\n{"code":"graft_ai_not_configured","message":"No AI connector is configured."}',
			{ status: 501 },
		);
		expect(await extractRestError(res, 'Fallback')).toBe('No AI connector is configured.');
	});

	it('falls back to status code when Response body is not JSON', async () => {
		const res = new Response('<html>502 Bad Gateway</html>', { status: 502 });
		expect(await extractRestError(res, 'AI request failed')).toBe('AI request failed (HTTP 502)');
	});

	it('turns a 503 prompt_network_error timeout into a readable timeout message', async () => {
		const res = new Response(
			JSON.stringify({
				code: 'prompt_network_error',
				message:
					'Network error occurred while sending POST request to https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent: cURL error 28: Operation timed out after 30001 milliseconds with 0 bytes received',
				data: {
					status: 503,
					exception_class: 'WordPress\\AiClient\\Providers\\Http\\Exception\\NetworkException',
				},
			}),
			{ status: 503, headers: { 'Content-Type': 'application/json' } },
		);
		const message = await extractRestError(res, 'AI request failed');
		expect(message).toContain('timed out');
		expect(message).toContain('graft_ai_request_timeout');
	});

	it('turns a non-timeout prompt_network_error into a readable connection error', async () => {
		const err = {
			code: 'prompt_network_error',
			message: 'Network error occurred: Could not resolve host',
			data: { status: 503 },
		};
		expect(await extractRestError(err, 'AI request failed')).toBe(
			"Could not reach the AI provider. Check the site's network connection and AI connector settings, then try again.",
		);
	});

	it('produces clear messages for non-JSON 503 and 504 responses and response-like objects', async () => {
		const res504 = new Response('<html>504 Gateway Time-out</html>', { status: 504 });
		expect(await extractRestError(res504, 'AI request failed')).toBe('The AI request timed out (HTTP 504). Try again.');

		const responseLike = {
			status: 503,
			text: async () => '<html>Service Unavailable</html>',
		};
		expect(await extractRestError(responseLike, 'AI request failed')).toBe('The AI service is temporarily unavailable (HTTP 503). Try again.');
	});
});

describe('Authoring', () => {
	it('hides the spec editor initially until the user clicks Write spec manually', () => {
		const el = render(<Authoring surface={minimalSurface} onSaved={vi.fn()} onCancel={vi.fn()} />);
		expect(el.querySelector('#graft-spec-source')).toBeNull();
		const openBtn = el.querySelector<HTMLButtonElement>('[data-graft-open-spec]');
		expect(openBtn).not.toBeNull();
		act(() => {
			openBtn!.click();
		});
		expect(el.querySelector('#graft-spec-source')).not.toBeNull();
	});

	it('opens the spec editor immediately when initialSource is provided', () => {
		const el = render(<Authoring surface={minimalSurface} initialSource={TEMPLATE} onSaved={vi.fn()} onCancel={vi.fn()} />);
		expect(el.querySelector('#graft-spec-source')).not.toBeNull();
		const summary = el.querySelector('[data-graft-spec-summary]');
		expect(summary?.textContent).toContain('What it does');
		expect(summary?.textContent).toContain('One observable behavior per line');
		const toggleBtn = el.querySelector<HTMLButtonElement>('[data-graft-toggle-source]');
		expect(toggleBtn?.textContent).toBe('Hide spec source');
		act(() => {
			toggleBtn!.click();
		});
		expect(el.querySelector('#graft-spec-source')).toBeNull();
		expect(el.querySelector<HTMLButtonElement>('[data-graft-toggle-source]')?.textContent).toBe('Edit spec source');
	});

	it('fills the description box when clicking a starter idea chip', () => {
		const el = render(<Authoring surface={minimalSurface} onSaved={vi.fn()} onCancel={vi.fn()} />);
		const chip = el.querySelector<HTMLButtonElement>('[data-graft-ideas] button');
		expect(chip).not.toBeNull();
		act(() => {
			chip!.click();
		});
		const requestInput = el.querySelector<HTMLTextAreaElement>('#graft-spec-request');
		expect(requestInput?.value.length).toBeGreaterThan(20);
	});

	it('offers the Pre-publish checklist idea and notes that it checks saved values', () => {
		const el = render(<Authoring surface={minimalSurface} onSaved={vi.fn()} onCancel={vi.fn()} />);
		const chip = [...el.querySelectorAll<HTMLButtonElement>('[data-graft-ideas] button')].find((btn) => btn.textContent?.includes('Pre-publish checklist'));
		expect(chip).toBeDefined();
		act(() => {
			chip!.click();
		});
		const requestInput = el.querySelector<HTMLTextAreaElement>('#graft-spec-request');
		expect(requestInput?.value).toContain('saved headline');
		expect(requestInput?.value).toContain('save and reload');
	});

	it('shows an AI connector warning with link while still allowing in-place retry', () => {
		const el = render(
			<Authoring
				surface={minimalSurface}
				aiAvailable={false}
				connectorsUrl="/wp-admin/options-connectors.php"
				onSaved={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		const notice = el.querySelector('[data-graft-ai-unavailable]');
		expect(notice?.textContent).toContain('No AI connector is configured');
		expect(notice?.querySelector('a')?.getAttribute('href')).toBe('/wp-admin/options-connectors.php');
		const requestInput = el.querySelector<HTMLTextAreaElement>('#graft-spec-request');
		expect(requestInput?.disabled).toBe(false);
	});
});

describe('SpecEditor', () => {
	it('marks diagnostic lines in the gutter', () => {
		const el = render(
			<SpecEditor
				id="graft-spec-source"
				value={TEMPLATE}
				onChange={vi.fn()}
				diagnostics={[{ severity: 'error', message: 'Unknown scope', line: 10 }]}
				valid={false}
			/>,
		);
		const errorLine = el.querySelector('[data-graft-line-status="error"]');
		expect(errorLine?.textContent).toBe('10');
	});
});

describe('AdvancedSettings', () => {
	it('loads non-legacy models on expand and saves a selected model', async () => {
		const fetchSettings = vi.fn().mockResolvedValue({
			model: '',
			models: [
				{ key: 'google/gemini-4-carbon', id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'google', provider_name: 'Google' },
				{ key: 'anthropic/claude-sonnet-4-6', id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', provider: 'anthropic', provider_name: 'Anthropic' },
			],
		});
		const saveSettings = vi.fn().mockResolvedValue({
			model: 'anthropic/claude-sonnet-4-6',
			models: [
				{ key: 'google/gemini-4-carbon', id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'google', provider_name: 'Google' },
				{ key: 'anthropic/claude-sonnet-4-6', id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', provider: 'anthropic', provider_name: 'Anthropic' },
			],
		});
		const onNotify = vi.fn();

		const el = render(<AdvancedSettings fetchSettings={fetchSettings} saveSettings={saveSettings} onNotify={onNotify} />);
		expect(el.querySelector('[data-graft-ai-model]')).toBeNull();

		const toggle = el.querySelector<HTMLButtonElement>('[data-graft-advanced-toggle]');
		await act(async () => {
			toggle!.click();
		});
		expect(fetchSettings).toHaveBeenCalledTimes(1);

		const select = el.querySelector<HTMLSelectElement>('[data-graft-ai-model]');
		expect(select).not.toBeNull();
		expect(Array.from(select!.options).map((o) => o.value)).toEqual(['', 'google/gemini-4-carbon', 'anthropic/claude-sonnet-4-6']);

		const saveBtn = el.querySelector<HTMLButtonElement>('[data-graft-save-ai-settings]');
		expect(saveBtn?.disabled).toBe(true);

		act(() => {
			select!.value = 'anthropic/claude-sonnet-4-6';
			select!.dispatchEvent(new Event('change', { bubbles: true }));
		});
		expect(saveBtn?.disabled).toBe(false);

		await act(async () => {
			saveBtn!.click();
		});
		expect(saveSettings).toHaveBeenCalledWith('anthropic/claude-sonnet-4-6');
		expect(onNotify).toHaveBeenCalledWith('AI model set to anthropic/claude-sonnet-4-6.', 'success');
	});

	it('preserves a previously saved model as unavailable if it is no longer returned', async () => {
		const fetchSettings = vi.fn().mockResolvedValue({
			model: 'openai/gpt-5.4',
			models: [{ key: 'google/gemini-4-carbon', id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'google', provider_name: 'Google' }],
		});
		const el = render(<AdvancedSettings fetchSettings={fetchSettings} saveSettings={vi.fn()} />);
		await act(async () => {
			el.querySelector<HTMLButtonElement>('[data-graft-advanced-toggle]')!.click();
		});
		const select = el.querySelector<HTMLSelectElement>('[data-graft-ai-model]');
		expect(Array.from(select!.options).map((o) => o.textContent)).toContain('openai/gpt-5.4 (currently unavailable)');
	});

	it('preserves a valid pending selection on refresh and displays per-provider discovery errors', async () => {
		const fetchSettings = vi
			.fn()
			.mockResolvedValueOnce({
				model: 'google/gemini-4-carbon',
				models: [
					{ key: 'google/gemini-4-carbon', id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', provider: 'google', provider_name: 'Google' },
					{ key: 'anthropic/claude-sonnet-4-6', id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', provider: 'anthropic', provider_name: 'Anthropic' },
				],
			})
			.mockResolvedValueOnce({
				model: 'google/gemini-4-carbon',
				models: [
					{ key: 'anthropic/claude-sonnet-4-6', id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', provider: 'anthropic', provider_name: 'Anthropic' },
				],
				discovery_errors: [{ provider: 'google', provider_name: 'Google', message: 'Network error' }],
			});
		const el = render(<AdvancedSettings fetchSettings={fetchSettings} saveSettings={vi.fn()} />);
		await act(async () => {
			el.querySelector<HTMLButtonElement>('[data-graft-advanced-toggle]')!.click();
		});
		const select = el.querySelector<HTMLSelectElement>('[data-graft-ai-model]')!;
		act(() => {
			select.value = 'anthropic/claude-sonnet-4-6';
			select.dispatchEvent(new Event('change', { bubbles: true }));
		});
		await act(async () => {
			el.querySelector<HTMLButtonElement>('[data-graft-refresh-ai-models]')!.click();
		});
		expect(el.querySelector<HTMLSelectElement>('[data-graft-ai-model]')?.value).toBe('anthropic/claude-sonnet-4-6');
		expect(el.querySelector('[data-graft-discovery-errors]')?.textContent).toContain('Google');
	});
});

