import type { BuildFormat } from '../build/format.ts';
import { bridgeCompiler } from './compiler.ts';
import { invokeBridge } from './invoke.ts';
import { isBridgeBuild, type BridgeFormatOptions } from './types.ts';
import { bridgeRefs, migrateBridge, slotPropsUsedBridge, validateBridge } from './validate.ts';

/**
 * Creates a `BuildFormat` for declarative `graft-bridge/1.0` non-UI builds.
 * Accepts an optional host name or options object; defaults to host-agnostic `'*'`.
 */
export function createBridgeFormat(hostOrOptions?: string | BridgeFormatOptions): BuildFormat {
	const options: BridgeFormatOptions = typeof hostOrOptions === 'string' ? { host: hostOrOptions } : (hostOrOptions ?? {});
	return {
		name: options.name ?? 'Graft Bridge',
		host: options.host ?? '*',
		handles: isBridgeBuild,
		validate: validateBridge,
		refs: (build) => bridgeRefs(build),
		snapshot: () => ({ texts: [], tables: [], actions: [], inputs: [] }),
		invoke: invokeBridge,
		migrate: migrateBridge,
		slotPropsUsed: slotPropsUsedBridge,
		compiler: bridgeCompiler(),
	};
}

/** Default host-agnostic `BuildFormat` for `graft-bridge/1.0` builds. */
export const bridgeFormat: BuildFormat = createBridgeFormat();
