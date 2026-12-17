/**
 * Standard WebExtension `browser` namespace (Firefox, Safari, and Chrome 148+).
 * Typed from `@types/chrome` plus Firefox's `sidebarAction`.
 */
interface SidebarActionApi {
	toggle(): Promise<void>;
	open(): Promise<void>;
}

declare const browser: typeof chrome & {
	sidebarAction?: SidebarActionApi;
};
