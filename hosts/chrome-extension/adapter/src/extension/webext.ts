/**
 * WebExtension API namespace: prefers `browser` (Firefox, Safari, and Chrome 148+)
 * for native Promise-returning APIs and Firefox-specific APIs (`sidebarAction`),
 * falling back to `chrome` in older Chromium.
 */

export interface SidebarActionApi {
	toggle(): Promise<void>;
	open(): Promise<void>;
}

export type WebExtApi = typeof chrome & {
	sidebarAction?: SidebarActionApi;
};

export const webext: WebExtApi = ((globalThis as { browser?: WebExtApi }).browser ?? chrome) as WebExtApi;
