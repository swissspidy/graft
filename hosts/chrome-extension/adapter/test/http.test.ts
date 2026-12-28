import { describe, expect, it } from 'vitest';
import type { Capability } from '@swissspidy/graft-core';
import { buildRequest, CallError, perform, project, viewerRole } from '../src/host/http.ts';
import { tasklet } from '../src/apps/tasklet.ts';

const list = tasklet.capabilities['tasks.list']!;
const complete = tasklet.capabilities['tasks.complete']!;
const respond = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('HTTP bindings', () => {
	it('builds requests on the page origin from the binding and the input', () => {
		const { url, init } = buildRequest(list.binding, { project: 'launch', status: 'open' }, 'http://127.0.0.1:4490');
		expect(url).toBe('http://127.0.0.1:4490/api/projects/launch/tasks?status=open');
		expect(init).toMatchObject({ method: 'GET', credentials: 'include', redirect: 'error' });
		const post = buildRequest(complete.binding, { id: 't1' }, 'http://127.0.0.1:4490');
		expect(post.init.headers).toMatchObject({ 'X-Requested-With': 'tasklet' });
	});

	it('encodes path parameters, so an input cannot walk to another endpoint or origin', () => {
		expect(buildRequest(list.binding, { project: '../members' }, 'https://app.example.com').url).toBe('https://app.example.com/api/projects/..%2Fmembers/tasks');
		expect(() => buildRequest({ method: 'GET', path: '//evil.example/x' }, {}, 'https://app.example.com')).toThrow(CallError);
		expect(() => buildRequest(list.binding, {}, 'https://app.example.com')).toThrow(/no "project"/);
		// Dots are not encoded, and URL would resolve them: /api/projects/../tasks is /api/tasks.
		for (const project of ['.', '..']) {
			expect(() => buildRequest(list.binding, { project }, 'https://app.example.com')).toThrow(/not a valid path segment/);
		}
		// Percent-encoded traversal in binding.path itself is refused before URL normalization.
		for (const badPath of ['/api/%2e%2e/admin', '/api/%2E%2E/admin', '/app1/public/%2e%2e/secret', '/api/%2fadmin', '/api/%5cadmin']) {
			expect(() => buildRequest({ method: 'GET', path: badPath }, {}, 'https://app.example.com', badPath.startsWith('/app1/') ? '/app1' : undefined)).toThrow(
				expect.objectContaining({ code: 'graft_invalid_binding' }),
			);
		}
		expect(buildRequest(list.binding, { project: '...' }, 'https://app.example.com').url).toBe('https://app.example.com/api/projects/.../tasks');
	});

	it('cuts answers down to the declared output', () => {
		const output = project(list.output, { tasks: [{ id: 't1', title: 'A', status: 'open', due: null, assignee: { id: 'ada', name: 'Ada', email: 'ada@x' }, secret: 1 }], next: 'x' });
		expect(output).toEqual({ tasks: [{ id: 't1', title: 'A', status: 'open', due: null, assignee: { id: 'ada', name: 'Ada' } }] });
	});

	it('maps refusals and answers that no longer match', async () => {
		const call = (status: number, body: unknown, capability: Capability = list) => perform(capability, { project: 'p' }, 'https://app.example.com', respond(status, body));
		await expect(call(401, {})).rejects.toMatchObject({ code: 'host_unauthorized' });
		await expect(call(403, {})).rejects.toMatchObject({ code: 'host_forbidden' });
		await expect(call(500, {})).rejects.toMatchObject({ code: 'host_error' });
		await expect(call(200, { tasks: [{ id: 't1', title: 'A', status: 'open', dueDate: null, assignee: null }] })).rejects.toMatchObject({
			code: 'graft_drift',
			details: ['/tasks/0 is missing "due"'],
		});
		await expect(call(200, { tasks: [] })).resolves.toEqual({ tasks: [] });
	});

	it('handles 204 No Content without throwing graft_drift when output schema permits empty or null', async () => {
		const noContent = async () => new Response(null, { status: 204 });
		const nullCap: Capability = {
			...complete,
			output: { type: 'null' },
		};
		const emptyObjCap: Capability = {
			...complete,
			output: { type: 'object', properties: {} },
		};
		const requiredCap: Capability = {
			...complete,
			output: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
		};

		const falseCap: Capability = {
			...complete,
			output: false as unknown as Capability['output'],
		};

		await expect(perform(nullCap, { id: 't1' }, 'https://app.example.com', noContent)).resolves.toBeNull();
		await expect(perform(emptyObjCap, { id: 't1' }, 'https://app.example.com', noContent)).resolves.toEqual({});
		await expect(perform(requiredCap, { id: 't1' }, 'https://app.example.com', noContent)).rejects.toMatchObject({ code: 'graft_drift' });
		await expect(perform(falseCap, { id: 't1' }, 'https://app.example.com', noContent)).rejects.toMatchObject({
			code: 'graft_drift',
			details: expect.arrayContaining([expect.any(String)]),
		});
		await expect(perform(falseCap, { id: 't1' }, 'https://app.example.com', respond(200, null))).rejects.toMatchObject({
			code: 'graft_drift',
			details: expect.arrayContaining([expect.any(String)]),
		});
	});

	it('returns undefined from viewerRole() when the endpoint returns non-JSON, malformed JSON, or non-ok status', async () => {
		const viewer = { binding: { method: 'GET' as const, path: '/api/me' }, role: '/user/role' };

		await expect(viewerRole(viewer, 'https://app.example.com', respond(200, { user: { role: 'editor' } }))).resolves.toBe('editor');
		await expect(viewerRole(viewer, 'https://app.example.com', async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }))).resolves.toBeUndefined();
		await expect(viewerRole(viewer, 'https://app.example.com', async () => new Response('{broken', { status: 200, headers: { 'content-type': 'application/json' } }))).resolves.toBeUndefined();
		await expect(viewerRole(viewer, 'https://app.example.com', async () => new Response(null, { status: 401 }))).resolves.toBeUndefined();
		await expect(viewerRole({ binding: viewer.binding, role: '/toString' }, 'https://app.example.com', respond(200, {}))).resolves.toBeUndefined();
	});

	it('forwards explicit credentials mode (e.g. omit for private windows) in buildRequest, perform, and viewerRole', async () => {
		const defaultReq = buildRequest(list.binding, { project: 'launch' }, 'https://app.example.com');
		expect(defaultReq.init.credentials).toBe('include');

		const omitReq = buildRequest(list.binding, { project: 'launch' }, 'https://app.example.com', undefined, 'omit');
		expect(omitReq.init.credentials).toBe('omit');

		const seen: Array<{ url: string; credentials: RequestCredentials | undefined }> = [];
		const spyFetch = async (url: string, init: RequestInit) => {
			seen.push({ url, credentials: init.credentials });
			if (url.endsWith('/api/me')) {
				return new Response(JSON.stringify({ user: { role: 'member' } }), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response(JSON.stringify({ tasks: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
		};

		await perform(list, { project: 'launch' }, 'https://app.example.com', spyFetch);
		await perform(list, { project: 'launch' }, 'https://app.example.com', spyFetch, undefined, undefined, 'omit');
		const viewer = { binding: { method: 'GET' as const, path: '/api/me' }, role: '/user/role' };
		await viewerRole(viewer, 'https://app.example.com', spyFetch);
		await viewerRole(viewer, 'https://app.example.com', spyFetch, undefined, 'omit');

		expect(seen).toEqual([
			{ url: 'https://app.example.com/api/projects/launch/tasks', credentials: 'include' },
			{ url: 'https://app.example.com/api/projects/launch/tasks', credentials: 'omit' },
			{ url: 'https://app.example.com/api/me', credentials: 'include' },
			{ url: 'https://app.example.com/api/me', credentials: 'omit' },
		]);
	});
});
