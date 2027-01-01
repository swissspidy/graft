import type { Surface } from '../surface/types.ts';
import { isCan, walkValue } from './expressions.ts';
import type { UiFormat } from './format.ts';
import { isLiveDataSource } from './subscriptions.ts';
import { triggerRefs } from './triggers.ts';
import type { Build, Refs } from './types.ts';

/**
 * Computes every surface symbol a build uses. This is what the upgrade
 * static check diffs, so it is always derived from the build's content and
 * never taken from the build's own `refs`.
 */
export function extractRefs(build: Build, surface: Surface, format: UiFormat): Refs {
	// The UI's format says what it calls, checks and draws.
	const used = format.refs(build, surface);
	const capabilities = new Set<string>(used.capabilities);
	const scopes = new Set<string>(used.scopes);
	const subscriptions = new Set<string>();
	for (const source of Object.values(build.data)) {
		capabilities.add(source.call);
		if (isLiveDataSource(source)) {
			subscriptions.add(source.call);
		}
		walkValue(source.input, '', (value) => {
			if (isCan(value)) {
				scopes.add(value.$can);
			}
		});
	}
	for (const capability of capabilities) {
		const declared = Object.hasOwn(surface.capabilities, capability) ? surface.capabilities[capability] : undefined;
		for (const scope of declared?.scopes ?? []) {
			scopes.add(scope);
		}
	}

	const refs: Refs = {
		slot: build.mount.slot,
		capabilities: [...capabilities].sort(),
		scopes: [...scopes].sort(),
		catalog: used.catalog,
	};
	// Kept apart: viewers never get what triggers use, and the reverse.
	const triggers = triggerRefs(build, surface);
	if (triggers) {
		refs.triggers = triggers;
	}
	if (subscriptions.size > 0) {
		refs.subscriptions = [...subscriptions].sort();
	}
	return refs;
}
