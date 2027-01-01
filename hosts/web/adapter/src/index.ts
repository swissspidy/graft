export { webA2UI, webA2UIFormat, webHostGuide } from './a2ui.ts';
export {
	createWebGateway,
	GatewayRefusalError,
	isAiCapability,
	type AiAllowance,
	type CapabilityHandler,
	type CapabilityHandlerContext,
	type WebGatewayCallOptions,
	type WebGatewayCallRecord,
	type WebGatewayOptions,
	type WebGatewayPolicyUpdate,
	type WebLiveGateway,
} from './gateway.ts';
export {
	createWebHost,
	type InstallCustomizationInput,
	type InstalledWebCustomization,
	type UndoActivityResult,
	type UpdateSpecOptions,
	type UpdateSpecResult,
	type WebActivityEntry,
	type WebActivityUndoState,
	type WebHost,
	type WebHostOptions,
	type WebViewer,
} from './host.ts';
export {
	createWebReflect,
	registerWebMcpTools,
	type WebReflectActivitySummary,
	type WebReflectApi,
	type WebReflectCustomizationSummary,
} from './reflect.ts';
export {
	activateStagedFork,
	decodeShareableBundle,
	encodeShareableBundle,
	exportBundle,
	forkCustomization,
	importBundle,
	inspectBundle,
	MAX_SHAREABLE_BUNDLE_BYTES,
	SHAREABLE_BUNDLE_HASH_KEY,
	type ActivateForkResult,
	type BundleInspection,
	type DecodeShareableBundleResult,
	type ForkApproval,
	type ForkEdits,
	type ImportBundleResult,
	type StagedFork,
} from './remix.ts';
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
	createIndexedDbStorage,
	createLocalStorage,
	createMemoryStorage,
	type WebHostStorage,
} from './storage.ts';
export {
	createDemoBoardSurface,
	createWebCan,
	defineWebSurface,
	usableWebScopes,
	WEB_HOST,
	type WebSurfaceConfig,
} from './surface.ts';
export {
	createBroadcastTransport,
	type BroadcastChannelLike,
	type BroadcastTransportOptions,
	type WebBroadcastTransport,
	type WebHostEvent,
} from './transport.ts';
export {
	mountSlot,
	type VanillaMountHandle,
	type VanillaMountOptions,
	type VanillaNotice,
} from './vanilla.ts';
