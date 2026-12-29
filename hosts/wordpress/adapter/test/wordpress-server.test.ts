import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { stopGroup } from '../src/wordpress-server.ts';

describe('stopGroup', () => {
	it('kills a process that ignores being asked to stop, and waits for it', async () => {
		const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')"], {
			stdio: ['ignore', 'pipe', 'ignore'],
			detached: true,
		});
		await once(child.stdout!, 'data');
		await stopGroup(child, 200);
		expect(child.signalCode).toBe('SIGKILL');
	});
});
