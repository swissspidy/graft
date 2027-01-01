import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEMO_CSS = `
*,*::before,*::after{box-sizing:border-box}
body{margin:0;font:14px/1.5 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f7f5f0;color:#141413;overflow-x:clip}
a{color:#1d4ed8;text-decoration:none}
a:hover{text-decoration:underline}
.layout{max-width:1120px;margin:0 auto;padding:20px;display:flex;flex-direction:column;gap:16px}
.topbar{display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px 20px;background:#fff;border:1px solid #dfd9ce;border-radius:12px;padding:18px}
.topbar h1{margin:0;font-size:20px;letter-spacing:-0.015em;line-height:1.25}
.subtitle{margin:4px 0 0;color:#4b4a46;font-size:13px}
.controls{display:flex;gap:10px 16px;align-items:center;flex-wrap:wrap;font-size:13px}
.controls select{font:inherit;padding:5px 8px;border:1px solid #c8c0b1;border-radius:7px;background:#fff;color:#141413}
.toggle{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:500}
.panel{background:#fff;border:1px solid #dfd9ce;border-radius:12px;padding:18px;display:flex;flex-direction:column;gap:12px;min-width:0}
.panel h2{margin:0;font-size:15px;font-weight:650;letter-spacing:-0.01em}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:16px}
.inline-form{display:flex;gap:8px;min-width:0}
.inline-form input{flex:1;min-width:0;padding:8px 11px;border:1px solid #c8c0b1;border-radius:8px;font:inherit;background:#fff;color:#141413}
.button-row{display:flex;gap:8px;flex-wrap:wrap}
button{font:inherit;font-size:13px;font-weight:600;padding:7px 13px;border:1px solid #1d4ed8;border-radius:8px;background:#fff;color:#1d4ed8;cursor:pointer;white-space:nowrap;transition:background-color 120ms ease,border-color 120ms ease}
button:hover{background:#eff4ff}
button.primary{background:#1d4ed8;color:#fff;border-color:#1d4ed8}
button.primary:hover{background:#1e40af;border-color:#1e40af}
textarea{width:100%;max-width:100%;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;padding:10px;border:1px solid #c8c0b1;border-radius:8px;background:#faf9f6;color:#141413}
.status-box{margin:0;padding:9px 11px;background:#f7f5f0;border:1px solid #dfd9ce;border-radius:8px;font-size:13px;word-break:break-word}
.meta{margin:0;color:#6b6963;font-size:12px}
.activity-list{margin:0;padding-left:18px;font-size:13px;display:flex;flex-direction:column;gap:4px}
.code-box{margin:0;padding:12px;background:#14161a;color:#e4e7ec;border-radius:8px;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;overflow:auto;max-height:260px;max-width:100%}
.graft-slot{display:flex;flex-direction:column;gap:12px;min-width:0}
.graft-card{border:1px solid #dfd9ce;border-radius:10px;padding:14px;background:#faf9f6;min-width:0}
.graft-title{font-weight:650;margin:0 0 8px;font-size:15px;color:#141413}
.graft-heading{margin:2px 0 6px;font-size:14px;font-weight:650;color:#141413}
.graft-text{margin:0;color:#4b4a46}
.graft-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.graft-column{display:flex;flex-direction:column;gap:8px;min-width:0}
.graft-table-wrap{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;background:#fff;border:1px solid #dfd9ce;border-radius:8px}
.graft-table{border-collapse:collapse;width:100%;font-size:13px}
.graft-table th,.graft-table td{text-align:left;padding:9px 11px;border-bottom:1px solid #eeeae1;vertical-align:middle}
.graft-table th{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;color:#6b6963;background:#faf9f6}
.graft-table tbody tr:last-child td{border-bottom:none}
.graft-notice{padding:8px 12px;border:1px solid #bfdbfe;background:#eff6ff;color:#1e3a8a;border-radius:8px;margin:0 0 8px;font-size:13px}
.graft-notice.error{border-color:#fecaca;color:#991b1b;background:#fef2f2}
.graft-notice.success{border-color:#bbf7d0;color:#156e39;background:#ecfdf3}
.graft-tone-success{color:#156e39;font-weight:500}
.graft-tone-info{color:#1d4ed8;font-weight:500}
@media (max-width:640px){
.layout{padding:12px;gap:12px}
.topbar,.panel{padding:14px}
.topbar h1{font-size:18px}
.graft-card{padding:12px}
.graft-table-wrap{background:transparent;border:none;border-radius:0;overflow:visible}
.graft-table thead{display:none}
.graft-table,.graft-table tbody{display:block;width:100%}
.graft-table tr{display:grid;grid-template-columns:1fr 1fr;gap:8px 12px;padding:12px;margin-bottom:10px;background:#fff;border:1px solid #dfd9ce;border-radius:9px}
.graft-table tr:last-child{margin-bottom:0}
.graft-table td{display:flex;flex-direction:column;gap:2px;padding:0;border-bottom:none}
.graft-table td[data-primary="true"]{grid-column:1 / -1;font-weight:650;font-size:14px;color:#141413;padding-bottom:6px;border-bottom:1px solid #eeeae1}
.graft-table td[data-label]:not([data-primary="true"]):not(.graft-actions-cell)::before{content:attr(data-label);font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;color:#6b6963}
.graft-table td.graft-actions-cell{grid-column:1 / -1;margin-top:4px}
.graft-table td.graft-actions-cell .graft-row{width:100%}
.graft-table td.graft-actions-cell button{width:100%}
}
@media (max-width:420px){
.inline-form{flex-direction:column}
.inline-form button{width:100%}
}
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
