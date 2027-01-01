# Graft Standalone Web Host (`@graft/web`)

A lightweight, zero-extension, zero-CMS embeddable Graft host that any browser frontend (React or vanilla JS) can embed directly.

## Architecture

- **`defineWebSurface()`** (`src/surface.ts`): Defines, content-hashes, and validates a `host: 'web'` `Surface` (slots, capabilities, role-mapped scopes, WS2 subscribable reads, WS1 conflict-aware undo bindings, and AI-gated capabilities).
- **`createWebContractSandbox()` & `verifyBundleInBrowser()`** (`src/sandbox.ts`): Browser-native, zero-network verification sandbox enforcing role-to-scope checks, JSON Schema input validation, output projection/drift detection, `surface.migrations` aliases, domain collections, and WS2 live push simulation.
- **`createWebGateway()`** (`src/gateway.ts`): 9-step capability gateway with live `extractRefs()`, preview guards, viewer audience & role-to-scope checks, schema validation/projection, `userActivation` enforcement, zero-spend AI allowance preflight (`graft_ai_not_configured` / `graft_ai_budget_exceeded`), stateful guards, runtime ceilings, and WS2 `createSubscriptionGateway()` live revocation.
- **`createBroadcastTransport()`** (`src/transport.ts`): Cross-tab `BroadcastChannel` reactive transport wired directly into WS2 subscriptions (with graceful in-tab fallback).
- **`createWebHost()`** (`src/host.ts`): Main host controller managing viewer roles, Safe Mode (instant unmount + subscription teardown), AI allowances, WS1 optimistic concurrency (`updateSpec`), WS1 conflict-aware undo (`undoActivity`), PII-scrubbed activity/drift logs, and `getHealthReport()` / `getFormattedHealthReport()`.
- **Browser-local Try & Remix / Fork** (`src/remix.ts`): `exportBundle`, `importBundle`, `inspectBundle`, `forkCustomization` (stamping `provenance.forkedFrom` and staging without auto-activation), and `activateStagedFork` (requiring explicit scope approval + passing `ContractSandbox` verification).
- **Renderers**:
  - Vanilla Shadow DOM (`mountSlot()` in `src/vanilla.ts`): Pure DOM APIs (zero `innerHTML`), constructed `CSSStyleSheet`, `event.isTrusted` enforcement.
  - React (`<GraftWebProvider>`, `<GraftSlot>`, `WebA2UIRoot`, `useGraftWebHost`, `useGraftHealth` in `@graft/web/react`).

## Embedding Examples

### React

```tsx
import { createDemoBoardSurface, createWebHost } from '@graft/web';
import { GraftSlot, GraftWebProvider, useGraftHealth } from '@graft/web/react';

const surface = await createDemoBoardSurface();
const host = createWebHost({
	surface,
	viewer: { id: 'alice', roles: ['member'] },
	handlers: {
		'tasks.list': () => ({ tasks }),
		// ...
	},
});

function App() {
	return (
		<GraftWebProvider host={host}>
			<GraftSlot slot="board.sidebar" props={{ board: { id: 'main' } }} />
		</GraftWebProvider>
	);
}
```

### Vanilla JS (Shadow DOM)

```ts
import { createDemoBoardSurface, createWebHost, mountSlot } from '@graft/web';

const surface = await createDemoBoardSurface();
const host = createWebHost({ surface, handlers });
const handle = mountSlot(document.getElementById('sidebar')!, host, 'board.sidebar', {
	props: { board: { id: 'main' } },
	shadow: true,
});
```

## Interactive Multi-Tab Demo

Run the local multi-tab interactive demo server:

```sh
npx tsx hosts/web/fixtures/demo/server.ts
# or once wired into root scripts: pnpm demo:web
```

Open two tabs at `http://127.0.0.1:4495/` (React) and `http://127.0.0.1:4495/vanilla` (Vanilla Shadow DOM) to test cross-tab `BroadcastChannel` reactivity, Try & Remix/Fork, zero-spend AI gating, conflict-aware undo, optimistic concurrency, Safe Mode, and `HealthReport`.
