import { prepareFixtures, startSite } from './site.ts';

/**
 * Serves the end-to-end tests' site (site.ts) on port 9400, or
 * GRAFT_E2E_PORT, to try things by hand. Run `pnpm build` first.
 */

const port = Number(process.env.GRAFT_E2E_PORT ?? 9400);
await prepareFixtures();
const server = await startSite(port);
console.log(`Starting http://127.0.0.1:${port}/wp-admin/ (admin, editor, contributor or subscriber; password "password")`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => void server.close().then(() => process.exit(0)));
}
server.process.on('exit', (code) => void server.close().then(() => process.exit(code ?? 0)));
