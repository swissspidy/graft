import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FixtureError, SandboxCallError, type Surface } from '@swissspidy/graft-core';
import { connectSandbox } from '../src/node/sandbox.ts';

const surface = JSON.parse(readFileSync(`${process.cwd()}/hosts/chrome-extension/adapter/surfaces/tasklet.json`, 'utf8')) as Surface;

function startFakeApp(meBody: () => { status: number; body: string }, seeded: Record<string, string[]> = { ada: ['member'] }): Promise<{ url: string; close: () => Promise<void> }> {
	return new Promise((resolve) => {
		const server: Server = createServer((req, res) => {
			const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
			if (path === '/__fixture/reset') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			if (path === '/__fixture/seed') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ users: seeded }));
				return;
			}
			if (path === '/login') {
				res.writeHead(303, { 'set-cookie': 'sid=1; Path=/', location: '/' });
				res.end();
				return;
			}
			if (path === '/api/me') {
				const reply = meBody();
				res.writeHead(reply.status, { 'content-type': 'application/json' });
				res.end(reply.body);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo;
			resolve({
				url: `http://127.0.0.1:${port}`,
				close: () => new Promise<void>((done) => server.close(() => done())),
			});
		});
	});
}

describe('connectSandbox viewer identity', () => {
	const closers: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const close of closers.splice(0)) {
			await close();
		}
	});

	it('fails seeding when the viewer endpoint returns malformed JSON for a roled fixture user', async () => {
		const app = await startFakeApp(() => ({ status: 200, body: '{broken' }));
		closers.push(app.close);
		const sandbox = connectSandbox(app.url, surface);

		await expect(sandbox.seed({ users: [{ as: 'ada', role: 'member' }] })).rejects.toThrow(FixtureError);
		await expect(sandbox.scopes('ada', ['tasks:read'])).rejects.toThrow(SandboxCallError);
	});

	it('reports the role established by the viewer endpoint rather than the fixture claim', async () => {
		let reply = { status: 200, body: JSON.stringify({ id: 'ada', role: 'guest' }) };
		const app = await startFakeApp(() => reply, { ada: ['member'] });
		closers.push(app.close);
		const sandbox = connectSandbox(app.url, surface);

		await expect(sandbox.seed({ users: [{ as: 'ada', role: 'member' }] })).resolves.toEqual({ users: { ada: ['guest'] } });

		// If the viewer endpoint later stops returning a valid role, scopes() refuses instead of returning empty scopes silently.
		reply = { status: 200, body: '{broken' };
		await expect(sandbox.scopes('ada', ['tasks:read'])).rejects.toMatchObject({ code: 'graft_drift' });
	});

	it('allows a fixture user seeded without roles when the viewer endpoint returns no role', async () => {
		const app = await startFakeApp(() => ({ status: 401, body: '{}' }), { anon: [] });
		closers.push(app.close);
		const sandbox = connectSandbox(app.url, surface);

		await expect(sandbox.seed({})).resolves.toEqual({ users: { anon: [] } });
		await expect(sandbox.scopes('anon', ['tasks:read'])).resolves.toEqual({ 'tasks:read': false });
	});
});
