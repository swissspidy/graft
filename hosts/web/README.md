# Graft Standalone Web Host (`@graft/web`)

A lightweight, zero-extension, zero-CMS embeddable Graft host that any browser frontend (React or vanilla JS) can embed directly.

## Architecture

- **`defineWebSurface()`** (`src/surface.ts`): Defines, content-hashes, and validates a `host: 'web'` `Surface` (slots, capabilities, role-mapped scopes, WS2 subscribable reads, WS1 conflict-aware undo bindings, and AI-gated capabilities).
- **`createWebContractSandbox()` & `verifyBundleInBrowser()`** (`src/sandbox.ts`): Browser-native, zero-network verification sandbox enforcing role-to-scope checks, JSON Schema input validation, output projection/drift detection, `surface.migrations` aliases, domain collections, and WS2 live push simulation.
- **`createWebGateway()`** (`src/gateway.ts`): 9-step capability gateway with live `extractRefs()`, preview guards, viewer audience & role-to-scope checks, schema validation/projection, `userActivation` enforcement, zero-spend AI allowance preflight (`graft_ai_not_configured` / `graft_ai_budget_exceeded`), stateful guards, runtime ceilings, and WS2 `createSubscriptionGateway()` live revocation.
- **`createBroadcastTransport()`** (`src/transport.ts`): Cross-tab `BroadcastChannel` reactive transport wired directly into WS2 subscriptions (with graceful in-tab fallback).
- **`createWebHost()`** (`src/host.ts`): Main host controller managing viewer roles, Safe Mode (instant unmount + subscription teardown), AI allowances, WS1 optimistic concurrency (`updateSpec`), WS1 conflict-aware undo (`undoActivity`), PII-scrubbed activity/drift logs, and `getHealthReport()` / `getFormattedHealthReport()`.
- **Browser-local Try & Remix / Fork** (`src/remix.ts`): `exportBundle`, `importBundle`, `inspectBundle`, `forkCustomization` (stamping `provenance.forkedFrom` and staging without auto-activation), `activateStagedFork` (requiring explicit scope approval + passing `ContractSandbox` verification), and zero-backend shareable URL codecs (`encodeShareableBundle` / `decodeShareableBundle` for `#graft-bundle=...`).
- **Read-only Reflection & WebMCP** (`src/reflect.ts`): `createWebReflect(host)` exposes frozen read-only snapshots of the surface, PII-scrubbed `HealthReport`, installed customizations, recent activity, and a plain-English `guide()`; `registerWebMcpTools(host)` registers read-only `graft_read_health` and `graft_describe_surface` tools on `document.modelContext` (with fallback to `navigator.modelContext`).
- **Renderers**:
  - Vanilla Shadow DOM (`mountSlot()` in `src/vanilla.ts`): Pure DOM APIs (zero `innerHTML`), constructed `CSSStyleSheet`, `event.isTrusted` enforcement.
  - React (`<GraftWebProvider>`, `<GraftSlot>`, `WebA2UIRoot`, `useGraftWebHost`, `useGraftHealth` in `@graft/web/react`).

## Embedding Examples

### 1. Create the Host and Install a Verified Customization

`createWebHost()` starts with an empty customization registry. Before mounting a slot, verify a customization bundle in `ContractSandbox` (or pass a pre-verified build) and explicitly approve its required scopes:

```ts
import { createDemoBoardSurface, createWebHost, importBundle } from '@graft/web';

const surface = await createDemoBoardSurface();
const host = createWebHost({
	surface,
	viewer: { id: 'alice', roles: ['member'] },
	handlers: {
		'tasks.list': () => ({ tasks }),
		// ...
	},
});

const imported = await importBundle(surface, bundleJson);
if (imported.ok && imported.bundle && imported.build && imported.verification) {
	await host.install({
		id: imported.bundle.spec.manifest.id,
		title: imported.bundle.title,
		source: imported.bundle.spec.source,
		manifest: imported.bundle.spec.manifest,
		specHash: imported.bundle.spec.hash,
		build: imported.build,
		verification: imported.verification,
		grant: ['tasks:read', 'tasks:write'],
		status: 'active',
	});
}
```

### 2. Mount in React

```tsx
import { GraftSlot, GraftWebProvider, useGraftHealth } from '@graft/web/react';

function App() {
	return (
		<GraftWebProvider host={host}>
			<GraftSlot slot="board.sidebar" props={{ board: { id: 'main' } }} />
		</GraftWebProvider>
	);
}
```

### 3. Mount in Vanilla JS (Shadow DOM)

```ts
import { mountSlot } from '@graft/web';

const handle = mountSlot(document.getElementById('sidebar')!, host, 'board.sidebar', {
	props: { board: { id: 'main' } },
	shadow: true,
});
```

## Interactive Multi-Tab Demo

Try it live in your browser (zero install):
- [React Demo](https://swissspidy.github.io/graft/web/)
- [Vanilla Shadow DOM Demo](https://swissspidy.github.io/graft/web/vanilla/)

Or run the local multi-tab interactive demo server:

```sh
pnpm demo:web
```

Open two tabs at `http://127.0.0.1:4495/` (React) and `http://127.0.0.1:4495/vanilla` (Vanilla Shadow DOM) to test cross-tab `BroadcastChannel` reactivity, Try & Remix/Fork with shareable `#graft-bundle=...` links and plain-English review cards, zero-spend AI gating, conflict-aware undo, optimistic concurrency, Safe Mode, `HealthReport`, and `window.__graftReflect`.
