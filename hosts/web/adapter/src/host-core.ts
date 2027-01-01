/**
 * Zero-DOM, zero-React host subset exported as `@graft/web/host` for `@graft/cli`,
 * verification scripts, and surface generators.
 */
export { webA2UI, webA2UIFormat, webHostGuide } from './a2ui.ts';
export {
	createWebContractSandbox,
	verifyBundleInBrowser,
	verifyInWebSandbox,
	type ContractCallEntry,
	type WebBundleVerificationResult,
	type WebContractSandbox,
	type WebVerifyTarget,
} from './sandbox.ts';
export {
	createDemoBoardSurface,
	createWebCan,
	defineWebSurface,
	usableWebScopes,
	WEB_HOST,
	type WebSurfaceConfig,
} from './surface.ts';
