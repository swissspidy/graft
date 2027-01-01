import { createA2UIFormat, type A2UIFormatHost } from '@swissspidy/graft-a2ui';
import type { HostGuide, Surface } from '@swissspidy/graft-core';
import { WEB_HOST } from './surface.ts';

/** Full Graft A2UI catalog for standalone web-app hosts (`graft:web`), including inputs. */
export const webA2UI: A2UIFormatHost = {
	host: WEB_HOST,
	catalogId: 'graft:web',
};

/** A2UI `UiFormat` for `host: 'web'`. */
export const webA2UIFormat = createA2UIFormat(webA2UI);

/** Compiler and verifier guide describing `host: 'web'` capabilities, fixtures, and assertions. */
export function webHostGuide(surface: Surface): HostGuide {
	const subscribable = Object.entries(surface.capabilities)
		.filter(([, cap]) => cap.kind === 'read' && cap.subscription !== undefined)
		.map(([name, cap]) => `${name} (${cap.subscription!.modes.join(', ')})`);

	const aiCapabilities = Object.entries(surface.capabilities)
		.filter(([, cap]) => Boolean((cap.binding as { ai?: unknown } | undefined)?.ai))
		.map(([name]) => name);

	const undoCapabilities = Object.entries(surface.capabilities)
		.filter(([, cap]) => Boolean((cap.binding as { undo?: unknown } | undefined)?.undo))
		.map(([name]) => name);

	const noteLines = [
		'Standalone embeddable web-app host (`host: web`, catalog `graft:web`):',
		'- Full base Graft A2UI catalog is supported: Text (including Markdown headings), Divider, Button, Table (with rowActions and cell tones), TextField, CheckBox, Row, Column, and Card.',
		'- Every capability runs through the in-app capability gateway enforcing viewer roles, granted scopes, JSON Schema validation, output schema projection, and runtime guards.',
		'- Subscribable read capabilities may set `"live": true` (or `{"mode": "snapshot" | "patch" | "invalidate"}`) on `data` sources; live updates are pushed reactively and revoked immediately on Safe Mode or scope revocation.',
		'- Capabilities with `guards.userActivation: true` (such as AI capabilities) can only be invoked from user-clicked events (never from `data` sources or live subscriptions); store their output in local UI state using event `store`.',
		'- AI capabilities (`binding.ai: true`) default to zero-spend (`graft_ai_not_configured`) until explicitly enabled with a call allowance.',
	];

	if (subscribable.length > 0) {
		noteLines.push(`- Subscribable read capabilities on this surface: ${subscribable.join('; ')}.`);
	}
	if (aiCapabilities.length > 0) {
		noteLines.push(`- AI-gated capabilities on this surface: ${aiCapabilities.join(', ')}.`);
	}
	if (undoCapabilities.length > 0) {
		noteLines.push(`- Undoable write capabilities on this surface: ${undoCapabilities.join(', ')}.`);
	}

	const hasAudiences = Array.isArray(surface.audiences) && surface.audiences.length > 0;

	return {
		fixtures: [
			'Fixtures are plain JSON objects executed in the zero-network browser ContractSandbox:',
			'- `users`: map of viewer aliases to a role string or array of role strings (e.g. `{"alice": "member", "bob": "viewer"}`).',
			'- `slots` / `slot` / `instances`: optional slot props provided to mounted slot instances (e.g. `{"board.sidebar": [{"board": {"id": "main"}}]}`).',
			'- `responses`: map of capability name to raw output value, `{ output, updates }`, `{ error: { code, message } }`, `{ sequence: [...] }`, or `{ rules: [{ when, role, afterCall, output, error, updates }] }`.',
			'- `errors`: optional map of capability name to `{ code, message, role?, when? }` refusal specs.',
			'- Domain collections: any other top-level array (e.g. `tasks: [{ id, title, status }]`) is automatically simulated for `*.list`, `*.get`, `*.create`, `*.update*`, and `*.delete*` capabilities.',
		].join('\n'),
		assertions: [
			'Host assertions supported by the web ContractSandbox:',
			'- `called`: `{ capability, input?, user?, count? }` or array of specs that must have been called.',
			'- `not_called`: capability name or array of names that must not have been called.',
			'- `mutations`: array of `{ capability, input? }` write calls in order.',
			'- `calls`: array of `{ capability, input?, user? }` records matched against the call journal.',
			'- Any seeded domain collection name (e.g. `tasks`): list of partial records expected to exist in the current collection state.',
		].join('\n'),
		notes: noteLines.join('\n'),
		...(hasAudiences ? {} : { implicitUsers: ['viewer'] }),
	};
}
