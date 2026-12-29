import type { Surface } from '@swissspidy/graft-core';
import { browserModel, CHROME } from '../browser/surface.ts';
import { pageMatchPattern } from '../host/pages.ts';
import { appModel, HOST } from '../host/surface.ts';

export type ExtensionTarget = 'chrome' | 'firefox';

export interface ManifestOptions {
	target?: ExtensionTarget;
	versionName?: string;
	/** Firefox add-on ID (`browser_specific_settings.gecko.id`). Defaults to `DEFAULT_FIREFOX_ID`. */
	geckoId?: string;
	/** Firefox self-hosted update manifest URL (`browser_specific_settings.gecko.update_url`). Must be HTTPS. */
	updateUrl?: string;
}

export const DEFAULT_FIREFOX_ID = 'graft@swissspidy.github.io';
/** Minimum Chrome version supporting the standard `browser.*` WebExtension namespace. */
export const MINIMUM_CHROME_EXTENSION = '148';
/** Minimum Firefox version supporting `tabGroups` (139+) and `data_collection_permissions` (140+). */
export const MINIMUM_FIREFOX = '140.0';

/**
 * The extension's manifest, derived from the surfaces it ships: host
 * permissions for exactly the apps' origins, the content script only on
 * the pages that have slots, and nothing else. With the browser's own
 * surface, also the permissions its scopes map to, the side panel (Chrome)
 * or sidebar (Firefox) it owns, and `alarms` when it runs triggers. No
 * externally_connectable, no web-accessible resources, no remote code.
 * Extension pages build their DOM without parsing markup, so Trusted Types
 * is enforced with no policy allowed: any string written to an HTML or
 * script sink throws.
 */
const CHROME_ONLY_OPTIONAL_PERMISSIONS = new Set(['readingList']);

export function extensionManifest(surfaces: Surface[], version: string, options?: string | ManifestOptions): Record<string, unknown> {
	const opts: ManifestOptions = typeof options === 'string' ? { versionName: options } : (options ?? {});
	const target: ExtensionTarget = opts.target ?? 'chrome';
	if (opts.updateUrl !== undefined && !opts.updateUrl.startsWith('https://')) {
		throw new Error(`Invalid Firefox update URL "${opts.updateUrl}" (must start with https://).`);
	}
	const origins = new Set<string>();
	const pages = new Set<string>();
	const permissions = new Set<string>(['storage']);
	const optionalPermissions = new Set<string>();
	const browserSurface = surfaces.find((surface) => surface.host === CHROME);
	for (const surface of surfaces.filter((s) => s.host === HOST)) {
		const model = appModel(surface);
		for (const origin of model.app.origins) {
			origins.add(origin);
			for (const anchor of Object.values(model.anchors)) {
				anchor.pages.forEach((page) => pages.add(pageMatchPattern(origin, page)));
			}
		}
	}
	if (browserSurface) {
		const model = browserModel(browserSurface);
		Object.values(model.permissions).flat().forEach((permission) => permissions.add(permission));
		Object.values(model.optionalPermissions ?? {})
			.flat()
			.forEach((permission) => {
				if (target !== 'firefox' || !CHROME_ONLY_OPTIONAL_PERMISSIONS.has(permission)) {
					optionalPermissions.add(permission);
				}
			});
		optionalPermissions.add('nativeMessaging');
		// On-demand discovery of site-offered <link rel="graft-spec|graft-bundle"> tags (ADR 0021), without <all_urls>.
		permissions.add('activeTab');
		permissions.add('scripting');
		if (target === 'chrome') {
			permissions.add('sidePanel');
			permissions.add('offscreen');
		}
	}
	const optionalHostPermissions = browserSurface ? ['http://127.0.0.1/*', 'http://localhost/*', 'https://*/*'] : [];
	if (surfaces.some((surface) => surface.triggers)) {
		permissions.add('alarms');
	}
	const extensionPagesCsp =
		browserSurface && target === 'chrome'
			? "script-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; require-trusted-types-for 'script'; trusted-types graft-fence"
			: "script-src 'self'; object-src 'none'; base-uri 'none'; require-trusted-types-for 'script'; trusted-types 'none'";
	const base = {
		manifest_version: 3,
		name: 'Graft',
		version,
		...(target === 'chrome' && opts.versionName ? { version_name: opts.versionName } : {}),
		description: 'Customizations for web apps you use and for your browser, verified against their acceptance criteria.',
		...(target === 'chrome'
			? { minimum_chrome_version: MINIMUM_CHROME_EXTENSION, storage: { managed_schema: 'managed_schema.json' } }
			: {
					browser_specific_settings: {
						gecko: {
							id: opts.geckoId ?? DEFAULT_FIREFOX_ID,
							strict_min_version: MINIMUM_FIREFOX,
							...(opts.updateUrl ? { update_url: opts.updateUrl } : {}),
							data_collection_permissions: { required: ['none'] },
						},
					},
				}),
		permissions: [...permissions].sort(),
		...(optionalPermissions.size > 0 ? { optional_permissions: [...optionalPermissions].sort() } : {}),
		host_permissions: [...origins].sort(),
		...(optionalHostPermissions.length > 0 ? { optional_host_permissions: optionalHostPermissions } : {}),
		background: target === 'firefox' ? { scripts: ['background.js'], type: 'module' } : { service_worker: 'background.js', type: 'module' },
		...(pages.size > 0 ? { content_scripts: [{ matches: [...pages].sort(), js: ['content.js'], run_at: 'document_idle', all_frames: false }] } : {}),
		options_ui: { page: 'options.html', open_in_tab: true },
		...(browserSurface
			? target === 'firefox'
				? { sidebar_action: { default_panel: 'sidepanel.html', default_title: 'Graft' }, action: { default_title: 'Graft' } }
				: { side_panel: { default_path: 'sidepanel.html' }, action: { default_title: 'Graft' } }
			: {}),
		content_security_policy: { extension_pages: extensionPagesCsp },
	};
	return base;
}
