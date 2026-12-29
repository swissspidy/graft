// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateSpec, type Surface } from '@swissspidy/graft-core';
import surfaceJson from '../../plugin/surfaces/7.1.json' with { type: 'json' };
import { Authoring, extractRestError, parseAuthoringParams, TEMPLATE, templateForContext } from '../src/client/authoring.tsx';
import { AdvancedSettings } from '../src/client/advanced-settings.tsx';
import { SpecEditor } from '../src/client/spec-editor.tsx';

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
	it('shows error status badge and marks textarea invalid when diagnostics have errors', () => {
		const el = render(
			<SpecEditor
				id="graft-spec-source"
				value={TEMPLATE}
				onChange={vi.fn()}
				diagnostics={[{ severity: 'error', message: 'Unknown scope', line: 10 }]}
				valid={false}
			/>,
		);
		expect(el.querySelector('[data-graft-editor-status="error"]')?.textContent).toBe('1 error');
		expect(el.querySelector('#graft-spec-source')?.getAttribute('aria-invalid')).toBe('true');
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

describe('contextual authoring (ADR 0022)', () => {
	it('generates valid starter templates for each supported slot context', () => {
		for (const ctx of [
			{ slot: 'dashboard.widget' },
			{ slot: 'posts.list.row-actions', mountOptions: { post_type: 'post' } },
			{ slot: 'post.editor.panel', mountOptions: { post_type: 'post' } },
			{ slot: 'admin.page', mountOptions: { menu: { parent: 'tools' } } },
		]) {
			const spec = templateForContext(ctx);
			const result = validateSpec(spec, { surface: minimalSurface });
			expect(result.ok, `Expected valid template for ${ctx.slot}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
			expect(result.spec?.manifest.mount.slot).toBe(ctx.slot);
		}
	});

	it('shows the context banner, prioritizes matching ideas, and seeds the manual editor template', () => {
		const el = render(
			<Authoring
				surface={minimalSurface}
				initialContext={{ slot: 'post.editor.panel', screen: 'Post editor', mountOptions: { post_type: 'post' } }}
				onSaved={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		const banner = el.querySelector('[data-graft-context-banner="post.editor.panel"]');
		expect(banner).not.toBeNull();
		expect(banner?.textContent).toContain('Targeting');

		const chips = Array.from(el.querySelectorAll('[data-graft-ideas] button')).map((btn) => btn.textContent);
		expect(chips[0]).toBe('Pre-publish checklist');

		act(() => {
			el.querySelector<HTMLButtonElement>('[data-graft-open-spec]')!.click();
		});
		const textarea = el.querySelector<HTMLTextAreaElement>('#graft-spec-source');
		expect(textarea?.value).toContain('slot: post.editor.panel');
	});

	it('parses deep-link query params for new, edit, and fork intents and ignores unknown slots', () => {
		expect(parseAuthoringParams('?page=graft-customizations&action=new&slot=dashboard.widget', minimalSurface)).toEqual({
			action: 'new',
			context: { slot: 'dashboard.widget', screen: minimalSurface.slots['dashboard.widget']?.title },
		});
		expect(parseAuthoringParams('?action=new&slot=posts.list.row-actions&post_type=event', minimalSurface)).toEqual({
			action: 'new',
			context: {
				slot: 'posts.list.row-actions',
				screen: minimalSurface.slots['posts.list.row-actions']?.title,
				mountOptions: { post_type: 'event' },
			},
		});
		expect(parseAuthoringParams('?action=new&slot=unknown.slot', minimalSurface)).toEqual({
			action: 'new',
		});
		expect(parseAuthoringParams('?action=edit&spec=review-queue', minimalSurface)).toEqual({
			action: 'edit',
			specId: 'review-queue',
		});
		expect(parseAuthoringParams('?action=edit&spec=../bad', minimalSurface)).toBeNull();
		expect(parseAuthoringParams('?action=fork&spec=waiting-posts', minimalSurface)).toEqual({
			action: 'fork',
			specId: 'waiting-posts',
		});
		expect(parseAuthoringParams('?action=fork&spec=../bad', minimalSurface)).toBeNull();
	});

	it('quotes YAML keyword and numeric post types and menu parents so starter templates remain valid strings', () => {
		const scalars = ['true', 'false', 'null', '123'];
		const customSurface: Surface = {
			...minimalSurface,
			slots: {
				...minimalSurface.slots,
				'posts.list.row-actions': {
					...minimalSurface.slots['posts.list.row-actions']!,
					options: {
						type: 'object',
						properties: { post_type: { type: 'string', enum: ['post', 'page', ...scalars] } },
						additionalProperties: false,
					},
				},
				'post.editor.panel': {
					...minimalSurface.slots['post.editor.panel']!,
					options: {
						type: 'object',
						required: ['title'],
						properties: {
							title: { type: 'string', minLength: 1 },
							post_type: { type: 'string', enum: ['post', 'page', ...scalars] },
						},
						additionalProperties: false,
					},
				},
				'admin.page': {
					...minimalSurface.slots['admin.page']!,
					options: {
						type: 'object',
						required: ['menu'],
						properties: {
							menu: {
								type: 'object',
								required: ['parent', 'title'],
								properties: {
									parent: { type: 'string', enum: ['posts', 'tools', ...scalars] },
									title: { type: 'string', minLength: 1 },
								},
								additionalProperties: false,
							},
						},
						additionalProperties: false,
					},
				},
			},
		};
		for (const scalar of scalars) {
			const rowSpec = templateForContext({ slot: 'posts.list.row-actions', mountOptions: { post_type: scalar } });
			const rowRes = validateSpec(rowSpec, { surface: customSurface });
			expect(rowRes.ok, `Expected valid row-actions template for ${scalar}: ${JSON.stringify(rowRes.diagnostics)}`).toBe(true);
			expect((rowRes.spec?.manifest.mount as Record<string, unknown>).post_type).toBe(scalar);

			const editorSpec = templateForContext({ slot: 'post.editor.panel', mountOptions: { post_type: scalar } });
			const editorRes = validateSpec(editorSpec, { surface: customSurface });
			expect(editorRes.ok, `Expected valid editor panel template for ${scalar}: ${JSON.stringify(editorRes.diagnostics)}`).toBe(true);
			expect((editorRes.spec?.manifest.mount as Record<string, unknown>).post_type).toBe(scalar);

			const pageSpec = templateForContext({ slot: 'admin.page', mountOptions: { menu: { parent: scalar } } });
			const pageRes = validateSpec(pageSpec, { surface: customSurface });
			expect(pageRes.ok, `Expected valid admin.page template for ${scalar}: ${JSON.stringify(pageRes.diagnostics)}`).toBe(true);
			expect(((pageRes.spec?.manifest.mount as Record<string, unknown>).menu as Record<string, unknown>).parent).toBe(scalar);
		}
	});

	it('hides the personal toggle and shows preserved team scope (including restrictive audience) when editing an existing team customization', () => {
		const el = render(
			<Authoring
				surface={minimalSurface}
				initialSource={TEMPLATE}
				editingSpecId="my-customization"
				initialScope={{ type: 'team', role: 'editor' }}
				roles={['administrator']}
				onSaved={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		expect(el.querySelector<HTMLElement>('[data-graft-personal-option]')?.hidden).toBe(true);
		expect(el.querySelector('[data-graft-editing-scope="team"]')?.textContent).toContain('editor');
		expect(el.querySelector('[data-graft-spec-summary]')?.textContent).toContain('Visible to editor (team)');

		const adminOnlySpec = TEMPLATE.replace('audience: [editor, administrator]', 'audience: [administrator]');
		const el2 = render(
			<Authoring
				surface={minimalSurface}
				initialSource={adminOnlySpec}
				editingSpecId="my-customization"
				initialScope={{ type: 'team', role: 'editor' }}
				roles={['administrator']}
				onSaved={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		expect(el2.querySelector('[data-graft-spec-summary]')?.textContent).toContain('Visible to editor (team) and administrator');
	});

	it('allows an administrator to edit another user personal customization without triggering notForMe', () => {
		const editorOnlySpec = TEMPLATE.replace('audience: [editor, administrator]', 'audience: [editor]');
		const el = render(
			<Authoring
				surface={minimalSurface}
				initialSource={editorOnlySpec}
				editingSpecId="my-customization"
				initialPersonal={true}
				initialScope={{ type: 'user' }}
				editingOtherOwner="Alex"
				roles={['administrator']}
				onSaved={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		expect(el.querySelector('[data-graft-not-for-me]')).toBeNull();
		expect(el.querySelector('[data-graft-editing-scope="user"]')?.textContent).toContain('Alex');
		expect(el.querySelector('[data-graft-spec-summary]')?.textContent).toContain('Only Alex');
		const buildBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === 'Build it');
		expect(buildBtn).toBeDefined();
		expect(buildBtn?.disabled).toBe(false);
	});

	it('disables Build it and warns when re-drafting an edited spec exhausts retries with a different id', async () => {
		const renamedSpec = TEMPLATE.replace('id: my-customization', 'id: accidental-duplicate');
		const model = {
			generate: vi.fn().mockResolvedValue({
				output: { spec: renamedSpec, questions: [] },
				model: 'stub-model',
			}),
		};
		const el = render(
			<Authoring
				surface={minimalSurface}
				initialSource={TEMPLATE}
				editingSpecId="my-customization"
				initialScope={{ type: 'org' }}
				model={model}
				onSaved={vi.fn()}
				onCancel={vi.fn()}
			/>,
		);
		const requestInput = el.querySelector<HTMLTextAreaElement>('#graft-spec-request')!;
		act(() => {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
			setter.call(requestInput, 'Add a filter by author.');
			requestInput.dispatchEvent(new Event('input', { bubbles: true }));
		});
		const redraftBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === 'Re-draft spec');
		expect(redraftBtn).toBeDefined();
		await act(async () => {
			redraftBtn!.click();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(model.generate).toHaveBeenCalledTimes(2);
		expect(el.querySelector('[data-graft-id-mismatch]')?.textContent).toContain('my-customization');
		expect(el.querySelector('[data-graft-id-mismatch]')?.textContent).toContain('accidental-duplicate');
		const buildBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((btn) => btn.textContent?.trim() === 'Build it');
		expect(buildBtn).toBeDefined();
		expect(buildBtn?.disabled).toBe(true);
	});

	it('imports a legacy PHP snippet into a valid spec and displays extracted stateContracts and surface gaps', async () => {
		const model = {
			generate: vi.fn().mockResolvedValue({
				output: {
					spec: TEMPLATE,
					stateContracts: [
						{
							kind: 'meta',
							name: '_editorial_notes',
							format: 'Plain text reviewer feedback string on draft posts.',
						},
					],
					gaps: [
						{
							behavior: 'Send Slack notification on approval',
							reason: 'Surface has no outbound webhook capability.',
						},
					],
				},
				model: 'stub-model',
			}),
		};
		const el = render(<Authoring surface={minimalSurface} model={model} onSaved={vi.fn()} onCancel={vi.fn()} />);

		const importModeBtn = el.querySelector<HTMLButtonElement>('[data-graft-extract-tab]');
		expect(importModeBtn).not.toBeNull();
		act(() => {
			importModeBtn!.click();
		});

		const codeInput = el.querySelector<HTMLTextAreaElement>('#graft-legacy-code');
		expect(codeInput).not.toBeNull();
		act(() => {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
			setter.call(codeInput!, "<?php add_action('wp_dashboard_setup', function() { echo get_post_meta(1, '_editorial_notes', true); });");
			codeInput!.dispatchEvent(new Event('input', { bubbles: true }));
		});

		const extractBtn = el.querySelector<HTMLButtonElement>('[data-graft-extract-submit]');
		expect(extractBtn).not.toBeNull();
		await act(async () => {
			extractBtn!.click();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(model.generate).toHaveBeenCalledTimes(1);
		expect(el.querySelector('[data-graft-spec-summary]')).not.toBeNull();
		const report = el.querySelector('[data-graft-extract-report]');
		expect(report).not.toBeNull();
		expect(report?.textContent).toContain('_editorial_notes');
		expect(report?.textContent).toContain('Send Slack notification on approval');
		expect(report?.textContent).toContain('Surface has no outbound webhook capability.');
	});
});



