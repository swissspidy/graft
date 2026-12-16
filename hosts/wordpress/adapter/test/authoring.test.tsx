// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Surface } from '@swissspidy/graft-core';
import surfaceJson from '../../plugin/surfaces/7.1.json' with { type: 'json' };
import { Authoring, extractRestError, TEMPLATE } from '../src/client/authoring.tsx';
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
