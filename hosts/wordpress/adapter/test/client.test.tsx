// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { formatValue } from '../src/cells.ts';

vi.mock('../src/client/browser-sandbox.ts', () => ({ browserSandbox: vi.fn() }));

import { promoteMessage } from '../src/client/admin.tsx';
import { createCan } from '../src/client/mount.tsx';

describe('createCan', () => {
	const can = createCan({ 'posts:read': true, 'posts.status:write': true, 'site:read': false });

	it('requires the scope to be granted and usable', () => {
		expect(can('posts:read', undefined)).toBe(true);
		expect(can('site:read', undefined)).toBe(false);
		expect(can('users.current:read', undefined)).toBe(false);
	});

	it('refines post scopes with the post\'s own can flags', () => {
		expect(can('posts.status:write', { id: 1, can: { publish: true, edit: true } })).toBe(true);
		expect(can('posts.status:write', { id: 1, can: { publish: false, edit: true } })).toBe(false);
		expect(can('posts.status:write', { id: 1 })).toBe(true);
		expect(createCan({})('posts.status:write', { can: { publish: true } })).toBe(false);
	});

	it('refines the review scope with the post\'s edit flag', () => {
		const contributor = createCan({ 'posts.review:write': true });
		expect(contributor('posts.review:write', { id: 1, can: { publish: false, edit: true } })).toBe(true);
		expect(contributor('posts.review:write', { id: 1, can: { publish: false, edit: false } })).toBe(false);
		expect(contributor('posts.status:write', { id: 1, can: { publish: false, edit: true } })).toBe(false);
	});
});

describe('formatValue', () => {
	it('formats statuses, empties and dates', () => {
		expect(formatValue('pending', 'status')).toBe('Pending');
		expect(formatValue(undefined)).toBe('—');
		expect(formatValue('2026-09-28T10:00:00Z', 'date')).toMatch(/2026/);
		expect(formatValue('not a date', 'date')).toBe('not a date');
	});
});

describe('promoteMessage', () => {
	it('prompts for review and approval when the promoted version is ready', () => {
		const result = promoteMessage('My notes', { spec_id: 'my-notes', version: 2, state: 'needs_approval' }, true);
		expect(result).toEqual({
			ready: true,
			message: 'Promoted "My notes" to a site-wide customization. Review its permissions and approve it to put it live.',
		});
	});

	it('explains how to attach a verified build when the promoted version is waiting for a build', () => {
		const withSurface = promoteMessage('My notes', { spec_id: 'my-notes', version: 2, state: 'building' }, true);
		expect(withSurface.ready).toBe(false);
		expect(withSurface.message).toContain('stays off until version 2 has a verified build');
		expect(withSurface.message).toContain('POST /graft/v1/specs/my-notes/versions/2/builds');

		const withoutSurface = promoteMessage('My notes', { spec_id: 'my-notes', version: 2, state: 'building' }, false);
		expect(withoutSurface.ready).toBe(false);
		expect(withoutSurface.message).toContain('surface is recorded');
		expect(withoutSurface.message).toContain('POST /graft/v1/specs/my-notes/versions/2/builds');
	});
});
