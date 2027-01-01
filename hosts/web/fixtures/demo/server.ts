import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEMO_CSS = `
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 system-ui,-apple-system,sans-serif;background:#f6f8fa;color:#1f2328}
.layout{max-width:1120px;margin:0 auto;padding:20px;display:flex;flex-direction:column;gap:16px}
.topbar{display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px;background:#fff;border:1px solid #d0d7de;border-radius:10px;padding:16px}
.topbar h1{margin:0;font-size:20px}
.subtitle{margin:4px 0 0;color:#57606a;font-size:13px}
.controls{display:flex;gap:14px;align-items:center;flex-wrap:wrap}
.toggle{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:500}
.panel{background:#fff;border:1px solid #d0d7de;border-radius:10px;padding:16px;display:flex;flex-direction:column;gap:10px}
.panel h2{margin:0;font-size:15px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px}
.inline-form{display:flex;gap:8px}
.inline-form input{flex:1;padding:6px 10px;border:1px solid #d0d7de;border-radius:6px;font:inherit}
.button-row{display:flex;gap:8px;flex-wrap:wrap}
button{font:inherit;padding:6px 12px;border:1px solid #0969da;border-radius:6px;background:#fff;color:#0969da;cursor:pointer}
button:hover{background:#f0f6fc}
button.primary{background:#0969da;color:#fff}
textarea{width:100%;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;padding:8px;border:1px solid #d0d7de;border-radius:6px}
.status-box{margin:0;padding:8px 10px;background:#f6f8fa;border:1px solid #d0d7de;border-radius:6px;font-size:13px;word-break:break-word}
.meta{margin:0;color:#57606a;font-size:12px}
.activity-list{margin:0;padding-left:18px;font-size:13px}
.code-box{margin:0;padding:10px;background:#0d1117;color:#e6edf3;border-radius:6px;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow:auto;max-height:260px}
.graft-slot{display:flex;flex-direction:column;gap:12px}
.graft-card{border:1px solid #d0d7de;border-radius:8px;padding:12px;background:#fff}
.graft-title{font-weight:600;margin:0 0 8px;font-size:15px}
.graft-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.graft-column{display:flex;flex-direction:column;gap:8px}
.graft-table{border-collapse:collapse;width:100%;font-size:13px}
.graft-table th,.graft-table td{text-align:left;padding:6px 8px;border-bottom:1px solid #eaeef2}
.graft-notice{padding:6px 10px;border-left:4px solid #0969da;background:#f6f8fa;border-radius:4px;margin:0 0 8px;font-size:13px}
.graft-notice.error{border-color:#cf222e;color:#cf222e;background:#ffebe9}
.graft-notice.success{border-color:#1a7f37;color:#1a7f37;background:#dafbe1}
.graft-tone-success{color:#1a7f37}
.graft-tone-info{color:#0969da}
`;

export function htmlShell(title: string, scriptPath: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>${DEMO_CSS}</style>
</head>
<body>
<div id="app">Loading Graft Web Host demo...</div>
<script type="module" src="${scriptPath}"></script>
</body>
</html>
`;
}

export async function bundleEntry(entryFile: string, options: { minify?: boolean } = {}): Promise<string> {
	const result = await esbuild.build({
		entryPoints: [resolve(__dirname, entryFile)],
		bundle: true,
		minify: options.minify ?? false,
		write: false,
		format: 'esm',
		platform: 'browser',
		target: 'es2022',
		jsx: 'automatic',
		nodePaths: [resolve(__dirname, '../../adapter/node_modules')],
		define: {
			'process.env.NODE_ENV': '"production"',
		},
	});
	const output = result.outputFiles?.[0];
	if (!output) {
		throw new Error(`esbuild produced no output for ${entryFile}`);
	}
	return output.text;
}

export interface DemoServerHandle {
	server: Server;
	port: number;
	url: string;
	close(): Promise<void>;
}

/**
 * Bundles the React and Vanilla demo clients in memory via esbuild and starts
 * the loopback HTTP server on `127.0.0.1`.
 */
export async function startDemoServer(portOverride?: number): Promise<DemoServerHandle> {
	const [reactJs, vanillaJs] = await Promise.all([
		bundleEntry('client-react.tsx'),
		bundleEntry('client-vanilla.ts'),
	]);

	const reactHtml = htmlShell('Graft Web Host — React Demo', '/assets/react.js');
	const vanillaHtml = htmlShell('Graft Web Host — Vanilla Shadow DOM Demo', '/assets/vanilla.js');

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
			res.end('Method Not Allowed');
			return;
		}
		const rawUrl = req.url ?? '/';
		if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
			res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
			res.end('Not Found');
			return;
		}
		let urlPath: string;
		try {
			urlPath = new URL(rawUrl, 'http://127.0.0.1').pathname;
		} catch {
			res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
			res.end('Bad Request');
			return;
		}
		if (urlPath === '/' || urlPath === '/index.html') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
			res.end(req.method === 'HEAD' ? undefined : reactHtml);
			return;
		}
		if (urlPath === '/vanilla' || urlPath === '/vanilla/') {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
			res.end(req.method === 'HEAD' ? undefined : vanillaHtml);
			return;
		}
		if (urlPath === '/assets/react.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
			res.end(req.method === 'HEAD' ? undefined : reactJs);
			return;
		}
		if (urlPath === '/assets/vanilla.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
			res.end(req.method === 'HEAD' ? undefined : vanillaJs);
			return;
		}
		if (urlPath === '/healthz') {
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true }));
			return;
		}
		res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
		res.end('Not Found');
	});

	const envPort = process.env.PORT !== undefined ? Number(process.env.PORT) : 4495;
	const listenPort = portOverride !== undefined ? portOverride : Number.isFinite(envPort) ? envPort : 4495;

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once('error', rejectListen);
		server.listen(listenPort, '127.0.0.1', () => {
			server.off('error', rejectListen);
			resolveListen();
		});
	});

	const address = server.address() as AddressInfo;
	const actualPort = address.port;
	const url = `http://127.0.0.1:${actualPort}`;

	return {
		server,
		port: actualPort,
		url,
		close: () =>
			new Promise<void>((resolveClose) => {
				server.close(() => resolveClose());
				server.closeAllConnections?.();
			}),
	};
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
	startDemoServer()
		.then((handle) => {
			console.log(`READY ${handle.url}`);
			const shutdown = () => {
				void handle.close().then(() => process.exit(0));
			};
			process.once('SIGTERM', shutdown);
			process.once('SIGINT', shutdown);
		})
		.catch((error) => {
			console.error(error instanceof Error ? error.stack ?? error.message : String(error));
			process.exit(1);
		});
}
