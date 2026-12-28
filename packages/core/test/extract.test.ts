import { describe, expect, it } from 'vitest';
import { extractSpec, type ModelClient, type ModelRequest, type Surface } from '../src/index.ts';
import { surface as acmeSurface } from './fixtures/acme.ts';

const surface: Surface = {
	...acmeSurface,
	audiences: ['manager', 'clerk'],
};

const legacyPhp = `<?php
// Legacy widget: shows open items, lets managers close them, and pings Slack on close.
add_action( 'admin_menu', function () {
	add_menu_page( 'Open Items', 'Open Items', 'manage_options', 'open-items', 'render_open_items' );
} );
function close_item( $id ) {
	update_post_meta( $id, '_item_status', 'done' );
	wp_remote_post( 'https://hooks.slack.com/services/XXX' );
}
`;

const validSpec = `---
graft: 1
id: open-items
host: acme
mount: { slot: page }
audience: [manager, clerk]
permissions:
  - items:read
  - items:write
---

# Open items

Lists open items and lets managers close them, setting item status to "done".

## Acceptance criteria

- Only open items are listed {#open-only}
- Closing an item sets its status to "done" {#close-sets-done}
- Clerks cannot see the close action {#clerks-no-close}
`;

function scripted(answers: unknown[]): ModelClient & { requests: ModelRequest[] } {
	const requests: ModelRequest[] = [];
	return {
		requests,
		async generate(request) {
			requests.push(request);
			const output = answers.shift();
			if (output === undefined) {
				throw new Error('No scripted answer left');
			}
			return { output, model: 'scripted-extract-model' };
		},
	};
}

describe('extractSpec', () => {
	it('extracts a validated spec with explicit surface gaps and persistent state contracts', async () => {
		const model = scripted([
			{
				spec: validSpec,
				gaps: [
					{
						behavior: 'Outbound Slack webhook on close',
						reason: 'The acme surface has no outbound HTTP webhook capability.',
					},
				],
				stateContracts: [
					{
						kind: 'status',
						name: '_item_status',
						format: 'string enum: "open" | "done"',
					},
				],
			},
		]);

		const result = await extractSpec({
			code: legacyPhp,
			filename: 'open-items.php',
			surface,
			model,
			notes: 'Keep it read-only for clerks.',
		});

		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.parsed.manifest.id).toBe('open-items');
		expect(result.gaps).toEqual([
			{
				behavior: 'Outbound Slack webhook on close',
				reason: 'The acme surface has no outbound HTTP webhook capability.',
			},
		]);
		expect(result.stateContracts).toEqual([
			{
				kind: 'status',
				name: '_item_status',
				format: 'string enum: "open" | "done"',
			},
		]);
		expect(result.model).toBe('scripted-extract-model');
		expect(model.requests).toHaveLength(1);
		expect(model.requests[0]!.purpose).toBe('extract');
		expect(model.requests[0]!.prompt).toContain('open-items.php');
		expect(model.requests[0]!.prompt).toContain('Keep it read-only for clerks.');
	});

	it('retries when the extracted spec fails surface validation and feeds errors back', async () => {
		const badSpec = validSpec.replace('slot: page', 'slot: nonexistent.slot');
		const model = scripted([
			{ spec: badSpec, gaps: [], stateContracts: [] },
			{ spec: validSpec, gaps: [], stateContracts: [] },
		]);

		const result = await extractSpec({ code: legacyPhp, surface, model });
		expect(result.ok).toBe(true);
		expect(model.requests).toHaveLength(2);
		expect(model.requests[1]!.prompt).toContain('nonexistent.slot');
	});

	it('rejects empty source code without calling the model', async () => {
		const model = scripted([]);
		const result = await extractSpec({ code: '   \n  ', surface, model });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]).toContain('empty');
		}
		expect(model.requests).toHaveLength(0);
	});

	it('returns errors and last candidate metadata when attempts are exhausted', async () => {
		const badSpec = validSpec.replace('items:read', 'bogus:read');
		const model = scripted([
			{
				spec: badSpec,
				gaps: [{ behavior: 'Slack ping', reason: 'Unsupported' }],
				stateContracts: [],
			},
		]);
		const result = await extractSpec({ code: legacyPhp, surface, model, maxAttempts: 1 });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors.some((e) => e.includes('bogus:read'))).toBe(true);
			expect(result.spec).toBe(badSpec.trim());
			expect(result.gaps).toHaveLength(1);
		}
	});

	it('retries when gap or stateContract metadata has blank fields instead of dropping them silently', async () => {
		const model = scripted([
			{
				spec: validSpec,
				gaps: [{ behavior: 'Slack ping', reason: '' }],
				stateContracts: [{ kind: 'status', name: '_item_status', format: '   ' }],
			},
			{
				spec: validSpec,
				gaps: [{ behavior: 'Slack ping', reason: 'No outbound HTTP capability.' }],
				stateContracts: [{ kind: 'status', name: '_item_status', format: 'open | done' }],
			},
		]);
		const result = await extractSpec({ code: legacyPhp, surface, model, maxAttempts: 2 });
		expect(result.ok).toBe(true);
		expect(model.requests).toHaveLength(2);
		expect(model.requests[1]!.prompt).toContain('gaps[0]');
		expect(model.requests[1]!.prompt).toContain('stateContracts[0]');
		if (result.ok) {
			expect(result.gaps).toHaveLength(1);
			expect(result.stateContracts).toHaveLength(1);
		}
	});

	it('clears stale candidate spec when a subsequent retry returns an empty spec', async () => {
		const badSpec = validSpec.replace('items:read', 'bogus:read');
		const model = scripted([
			{ spec: badSpec, gaps: [], stateContracts: [] },
			{
				spec: '',
				gaps: [{ behavior: 'Direct SQL migration', reason: 'Outside host surface.' }],
				stateContracts: [],
			},
		]);
		const result = await extractSpec({ code: legacyPhp, surface, model, maxAttempts: 2 });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.spec).toBeUndefined();
			expect(result.gaps).toEqual([{ behavior: 'Direct SQL migration', reason: 'Outside host surface.' }]);
		}
	});
});
