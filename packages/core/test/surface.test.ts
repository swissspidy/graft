import { describe, expect, it } from 'vitest';
import { hashSurface, MAX_TIMEOUT_MS, validateSpec, validateSurface, type Surface } from '../src/index.ts';

function surface(): Surface {
	return {
		graft: 1,
		host: 'acme',
		hostVersion: '1.0.0',
		slots: {
			'admin.page': {
				kind: 'owned',
				title: 'Page',
				options: {
					type: 'object',
					properties: { title: { type: 'string', minLength: 1 } },
					required: ['title'],
					additionalProperties: false,
				},
			},
			'list.row-actions': { kind: 'extension', title: 'Row actions', screen: 'list' },
			'old.page': { kind: 'owned', title: 'Old', deprecated: true, successor: 'admin.page' },
		},
		capabilities: {
			'items.list': {
				kind: 'read',
				input: { type: 'object' },
				output: { type: 'object', properties: { when: { type: 'string', format: 'date-time' } } },
				scopes: ['items:read'],
			},
		},
		scopes: { 'items:read': { title: 'See items' } },
		audiences: ['staff'],
	};
}

const spec = (frontmatter: string) => `---
graft: 1
id: demo
host: acme
${frontmatter}
---

# Demo

Something useful.

## Acceptance criteria

- It works {#works}
`;

describe('validateSurface', () => {
	it('accepts a consistent surface and returns its hash', async () => {
		const result = await validateSurface(surface());
		expect(result.diagnostics).toEqual([]);
		expect(result.ok).toBe(true);
		expect(result.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it('hashes the contract, not where it came from', async () => {
		const a = surface();
		const b = { ...surface(), hostVersion: '1.0.1', migrations: [] };
		const reordered = { ...surface(), scopes: { 'items:read': { title: 'See items' } }, slots: surface().slots };
		expect(await hashSurface(a)).toBe(await hashSurface(b));
		expect(await hashSurface(a)).toBe(await hashSurface(reordered));
		expect(await hashSurface(a)).not.toBe(await hashSurface({ ...a, audiences: ['staff', 'guests'] }));
	});

	it('verifies a stored hash', async () => {
		const s = surface();
		s.hash = await hashSurface(s);
		expect((await validateSurface(s)).ok).toBe(true);
		s.audiences = ['everyone'];
		expect((await validateSurface(s)).diagnostics.map((d) => d.code)).toEqual(['surface-hash-mismatch']);
	});

	it('reports references to undeclared symbols', async () => {
		const s = surface();
		s.slots['old.page']!.successor = 'gone.page';
		s.capabilities['items.list']!.scopes = ['items:write'];
		s.migrations = [{ op: 'rename', kind: 'capability', from: 'things.list', to: 'things.all' }];
		const result = await validateSurface(s);
		expect(result.ok).toBe(false);
		expect(result.diagnostics.map((d) => [d.code, d.path])).toEqual([
			['surface-unknown-slot', '/slots/old.page/successor'],
			['surface-unknown-scope', '/capabilities/items.list/scopes'],
			['surface-migration-target', '/migrations/0/to'],
		]);
	});

	it('rejects embedded schemas that do not compile', async () => {
		const s = surface();
		s.capabilities['items.list']!.input = { type: 'object', properties: { label: { type: 'strin' } } };
		expect((await validateSurface(s)).diagnostics).toEqual([
			expect.objectContaining({ code: 'surface-invalid-schema', path: '/capabilities/items.list/input' }),
		]);
	});

	it('rejects prototype property names as undeclared symbols', async () => {
		const s = surface();
		s.triggers = { minInterval: 3600, maxPerRun: 10, capabilities: ['constructor'], events: {} };
		s.migrations = [{ op: 'rename', kind: 'capability', from: 'items.list', to: 'constructor' }];
		const result = await validateSurface(s);
		expect(result.ok).toBe(false);
		expect(result.diagnostics.map((d) => [d.code, d.path])).toEqual([
			['surface-unknown-capability', '/triggers/capabilities/0'],
			['surface-migration-target', '/migrations/0/to'],
		]);
	});

	it('rejects documents of the wrong shape', async () => {
		const result = await validateSurface({ graft: 1, host: 'acme' });
		expect(result.ok).toBe(false);
		expect(result.diagnostics[0]?.code).toBe('surface-schema');
	});

	it('accepts valid capability.subscription and preserves surface hash when omitted', async () => {
		const base = surface();
		const baseHash = await hashSurface(base);
		const withUndefinedSub = surface();
		withUndefinedSub.capabilities['items.list']!.subscription = undefined;
		expect(await hashSurface(withUndefinedSub)).toBe(baseHash);

		const subscribable = surface();
		subscribable.capabilities['items.list']!.subscription = {
			modes: ['snapshot', 'patch', 'invalidate'],
			minIntervalMs: 0,
			rateLimit: { maxCalls: 10, windowMs: 1000 },
			maxSubscribers: 4,
		};
		const result = await validateSurface(subscribable);
		expect(result.ok).toBe(true);
		expect(result.diagnostics).toEqual([]);
		expect(result.hash).not.toBe(baseHash);
	});

	it('rejects subscription on write capabilities and userActivation capabilities', async () => {
		const s = surface();
		s.capabilities['items.write'] = {
			kind: 'write',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['items:read'],
			subscription: { modes: ['snapshot'] },
		};
		s.capabilities['items.gesture'] = {
			kind: 'read',
			input: { type: 'object' },
			output: { type: 'object' },
			scopes: ['items:read'],
			guards: { userActivation: true },
			subscription: { modes: ['invalidate'] },
		};
		const result = await validateSurface(s);
		expect(result.ok).toBe(false);
		expect(result.diagnostics.map((d) => [d.code, d.path])).toEqual([
			['surface-subscription-not-read', '/capabilities/items.write/subscription'],
			['surface-subscription-user-activation', '/capabilities/items.gesture/subscription'],
		]);
	});

	it('rejects out-of-bounds subscription cadence, rateLimit, maxSubscribers, and malformed modes', async () => {
		const overBounds = surface();
		overBounds.capabilities['items.list']!.subscription = {
			modes: ['snapshot'],
			minIntervalMs: MAX_TIMEOUT_MS + 1,
			rateLimit: { maxCalls: Number.MAX_SAFE_INTEGER + 10, windowMs: MAX_TIMEOUT_MS + 1 },
			maxSubscribers: Number.MAX_SAFE_INTEGER + 10,
		};
		const boundsResult = await validateSurface(overBounds);
		expect(boundsResult.ok).toBe(false);
		expect(boundsResult.diagnostics.map((d) => [d.code, d.path])).toEqual([
			['surface-invalid-subscription', '/capabilities/items.list/subscription/minIntervalMs'],
			['surface-invalid-subscription', '/capabilities/items.list/subscription/rateLimit/maxCalls'],
			['surface-invalid-subscription', '/capabilities/items.list/subscription/rateLimit/windowMs'],
			['surface-invalid-subscription', '/capabilities/items.list/subscription/maxSubscribers'],
		]);

		const emptyModes = surface();
		emptyModes.capabilities['items.list']!.subscription = { modes: [] };
		expect((await validateSurface(emptyModes)).diagnostics[0]?.code).toBe('surface-schema');

		const dupModes = surface();
		dupModes.capabilities['items.list']!.subscription = { modes: ['snapshot', 'snapshot'] };
		expect((await validateSurface(dupModes)).diagnostics[0]?.code).toBe('surface-schema');
	});
});

describe('validateSpec against a surface', () => {
	const s = surface();

	it('passes a spec that fits the surface', () => {
		const result = validateSpec(spec('mount: { slot: admin.page, title: Demo }\naudience: [staff]\npermissions: [items:read]'), { surface: s });
		expect(result.diagnostics).toEqual([]);
		expect(result.ok).toBe(true);
	});

	it('reports unknown slots, bad options, audiences and scopes on their lines', () => {
		const result = validateSpec(
			spec('mount:\n  slot: admin.page\n  color: red\naudience: [staff, guests]\npermissions: [items:read, items:write]'),
			{ surface: s },
		);
		expect(result.diagnostics.map((d) => [d.code, d.line])).toEqual([
			// A missing field is reported on the key of the mapping that lacks it.
			['mount-invalid-options', 5],
			['mount-invalid-options', 7],
			['audience-unknown', 8],
			['permission-unknown-scope', 9],
		]);
		expect(result.diagnostics[0]?.message).toBe('"mount" is missing required field "title".');
		expect(result.diagnostics[1]?.message).toBe('"mount" has unknown field "color".');

		const unknown = validateSpec(spec('mount: { slot: side.panel }\npermissions: []'), { surface: s });
		expect(unknown.diagnostics[0]?.message).toContain('Slot "side.panel" does not exist in acme 1.0.0. Available: admin.page');
	});

	it('warns about deprecated slots', () => {
		const result = validateSpec(spec('mount: { slot: old.page }\npermissions: []'), { surface: s });
		expect(result.ok).toBe(true);
		expect(result.diagnostics[0]?.message).toBe('Slot "old.page" is deprecated; use "admin.page".');
	});

	it('refuses a surface for another host', () => {
		const result = validateSpec(spec('mount: { slot: admin.page }\npermissions: []'), { surface: { ...s, host: 'other' } });
		expect(result.diagnostics.map((d) => d.code)).toEqual(['surface-host-mismatch']);
	});

	it('skips phase two when the manifest is invalid', () => {
		const result = validateSpec(spec('mount: { slot: nope }\npermissions: [BAD]'), { surface: s });
		expect(result.diagnostics.map((d) => d.code)).toEqual(['frontmatter-schema']);
	});
});
