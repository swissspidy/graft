import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test';

export type ViewerRole = 'viewer' | 'member' | 'admin';

export interface HealthReasonData {
	code: string;
	message: string;
}

export interface HealthDriftEventData {
	at: string;
	kind: 'slot' | 'capability';
	symbol: string;
	location?: string;
	details: string[];
}

export interface HealthTriggerFailureData {
	at: string;
	trigger: string;
	code?: string;
	message: string;
	paused?: boolean;
}

export interface HealthCheckAuditSummaryData {
	errors: number;
	warnings: number;
	codes: string[];
}

export interface CustomizationHealthData {
	id: string;
	title?: string;
	version?: number;
	specHash?: string;
	buildHash?: string;
	status: string;
	serving: boolean;
	notServedReason?: HealthReasonData | null;
	refusalsByCode: Record<string, number>;
	driftEvents?: HealthDriftEventData[];
	triggerFailures?: HealthTriggerFailureData[];
	checkAudit?: HealthCheckAuditSummaryData;
}

export interface HealthReportData {
	graft: 1;
	host: string;
	hostVersion?: string;
	generatedAt: string;
	surfaceHash?: string | null;
	safeMode: boolean;
	triggersPaused?: boolean;
	refusalsByCode: Record<string, number>;
	driftEvents: HealthDriftEventData[];
	customizations: CustomizationHealthData[];
	notes?: string[];
}

export interface BundleForkSourceData {
	url?: string;
	specId?: string;
	hash: string;
	title?: string;
}

export interface BundleProvenanceData {
	forkedFrom?: BundleForkSourceData;
	createdAt?: string;
}

export interface CustomizationBundleData {
	graft: 1;
	kind: 'customization';
	title: string;
	spec: {
		source: string;
		manifest: Record<string, unknown>;
		hash: string;
	};
	builds: Array<{
		build: Record<string, unknown>;
		verification: Record<string, unknown>;
	}>;
	provenance?: BundleProvenanceData;
}

export const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/;
export const ISO_TIMESTAMP_RE =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;
export const SAFE_MODE_ON_TEXT = 'Safe mode: ON (no customization is served or run)';
export const SAFE_MODE_OFF_TEXT = 'Safe mode: off';

// Narrowed to exclude `graft_not_allowed` so audience/role denial never masquerades as AI gating.
export const AI_REFUSAL_CODE_RE =
	/graft_ai_not_configured|graft_ai_budget_exceeded|graft_not_granted/;
export const AI_WORKSPACE_REFUSAL_RE =
	/graft_ai_not_configured|graft_ai_budget_exceeded|graft_not_granted|graft_not_allowed|\b(refus(ed|al)|denied|disabled|not\s+configured|not\s+granted|not\s+allowed|budget\s+exceeded|allowance\s+(is\s+)?off|zero[- ]spend)\b|\bai\b[^.\n]{0,30}\b(off|blocked)\b|\bblocked\s+by\b/i;
export const PERMISSION_REFUSAL_CODE_RE =
	/graft_not_granted|graft_not_allowed|graft_policy_disabled/;

// Narrowed to exclude neutral nouns (`json`, `provenance`, `hash`, `parse`) and "0 errors"/"0 failures".
export const REMIX_ERROR_RE =
	/(?<!\b0\s+|\bno\s+)\b(fail(ed|ure|ures|s)?|error(s)?)\b|\b(invalid|reject(ed)?|malformed|mismatch(ed)?|corrupt(ed)?|tamper(ed)?|refus(ed|al)?|cannot|blocked|unexpected|syntaxerror|syntax|unverified|not\s+(valid|verified|activated|applied|allowed))\b|bundle-invalid-provenance/i;
export const REMIX_VERIFY_SUCCESS_RE =
	/\b(verif(ied|ication\s+(passed|succeeded))|passed|valid|ready|succeeded|ok)\b/i;
// Deliberately omits bare `ok`/`succeeded`/`ready` so stale verify status cannot falsely pass activation.
export const REMIX_ACTIVATE_SUCCESS_RE =
	/(?<!\bnot\s+)\b(activat(ed|ion\s+(succeeded|success|ok|complete(d)?))|applied|live|updated|serving|installed|active)\b/i;

export const UNDO_ERROR_RE =
	/(?<!\b0\s+|\bno\s+)\b(fail(ed|ure|ures)?|error(s)?)\b|\b(refus(ed|al)?|reject(ed)?|cannot|unable|denied|blocked|conflict|nothing\s+to\s+undo|no\s+\w*\s*to\s+undo)\b|undo-conflict|undo-precondition-failed/i;
export const UNDO_SUCCESS_RE =
	/\b(undone|revert(ed)?|restor(ed)?|rolled\s+back|succeed(ed)?|success|complete(d)?)\b/i;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_PROVENANCE_KEYS = new Set(['forkedFrom', 'createdAt']);
const ALLOWED_FORK_SOURCE_KEYS = new Set(['url', 'specId', 'hash', 'title']);
const ASCII_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//i;

// Avoid bare `done` colliding with a read-only filter tab labeled "Done".
const TASK_WRITE_LABEL_RE =
	/complete|mark\s+done|close|finish|resolve|toggle|start|advance|triage|mark|archive|update|claim|reopen|promote|escalate/i;
const TASK_UTILITY_LABEL_RE =
	/^(refresh|reload|export|inspect|copy|details|all|open|done|todo|filter)$/i;
const AI_TRIAGE_LABEL_RE =
	/triage|brief|analy[sz]e|summari[sz]e|run|generate|ai|suggest|prioriti[sz]e|ask|refresh/i;

let taskCounter = 0;

export function uniqueTaskTitle(prefix: string): string {
	taskCounter += 1;
	const stamp = Date.now().toString(36);
	return `${prefix}-${stamp}-${taskCounter}`;
}

export function attachPageErrorGuard(page: Page): () => string[] {
	const errors: string[] = [];
	page.on('pageerror', (err) => {
		errors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
	});
	return () => [...errors];
}

export function assertNoPageErrors(getErrors: () => string[], label = 'page'): void {
	expect(getErrors(), `Expected zero uncaught pageerror exceptions on ${label}`).toEqual([]);
}

export async function readComposedText(locator: Locator): Promise<string> {
	await expect(locator).toBeAttached();
	return locator.evaluate((root) => {
		const ignoredTags = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'NOSCRIPT']);
		const collect = (node: Node): string => {
			if (node.nodeType === Node.TEXT_NODE) {
				return node.textContent ?? '';
			}
			if (node instanceof Element) {
				if (ignoredTags.has(node.tagName.toUpperCase())) {
					return '';
				}
				const parts: string[] = [];
				if (node.shadowRoot) {
					for (const child of Array.from(node.shadowRoot.childNodes)) {
						parts.push(collect(child));
					}
				}
				for (const child of Array.from(node.childNodes)) {
					parts.push(collect(child));
				}
				return parts.join(' ');
			}
			const parts: string[] = [];
			for (const child of Array.from(node.childNodes)) {
				parts.push(collect(child));
			}
			return parts.join(' ');
		};
		return collect(root).replace(/\s+/g, ' ').trim();
	});
}

export async function openDemo(page: Page, route: '/' | '/vanilla' | string = '/'): Promise<void> {
	await page.goto(route, { waitUntil: 'domcontentloaded' });
	await expect(page.getByTestId('graft-host-ready')).toBeAttached();
	await expect(page.getByTestId('slot-board-sidebar')).toBeVisible();
	await expect(page.getByTestId('slot-workspace-panel')).toBeAttached();
	// Ensure initial HealthReport JSON has rendered so the host lifecycle is settled.
	await readHealthReport(page);
}

export async function addTask(page: Page, title: string): Promise<void> {
	const input = page.getByTestId('add-task-input');
	const button = page.getByTestId('add-task-button');
	await expect(input).toBeVisible();
	await expect(button).toBeVisible();
	await input.fill(title);
	await button.click();
}

export async function setViewerRole(page: Page, role: ViewerRole): Promise<void> {
	const select = page.getByTestId('viewer-role-select');
	await expect(select).toBeVisible();
	await select.selectOption(role);
	await expect(select).toHaveValue(role);
}

export async function isToggleOn(locator: Locator): Promise<boolean> {
	await expect(locator).toBeVisible();
	return locator.evaluate((el) => {
		if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
			return el.checked;
		}
		const ariaChecked = el.getAttribute('aria-checked');
		if (ariaChecked !== null) {
			return ariaChecked === 'true';
		}
		const ariaPressed = el.getAttribute('aria-pressed');
		if (ariaPressed !== null) {
			return ariaPressed === 'true';
		}
		const nestedCheckbox = el.querySelector('input[type="checkbox"]');
		if (nestedCheckbox instanceof HTMLInputElement) {
			return nestedCheckbox.checked;
		}
		const dataChecked = el.getAttribute('data-checked');
		if (dataChecked !== null) {
			return dataChecked === 'true';
		}
		const dataActive = el.getAttribute('data-active');
		if (dataActive !== null) {
			return dataActive === 'true';
		}
		const dataState = el.getAttribute('data-state');
		if (dataState !== null) {
			return ['on', 'checked', 'active', 'enabled', 'true'].includes(dataState.toLowerCase());
		}
		const dataEnabled = el.getAttribute('data-enabled');
		if (dataEnabled !== null) {
			return dataEnabled === 'true';
		}
		// Cautious plain-button text fallback when no boolean attribute is present.
		const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
		if (/\b(turn|switch)\s+on\b/i.test(text)) {
			return false;
		}
		if (/\b(turn|switch)\s+off\b/i.test(text)) {
			return true;
		}
		const hasOn = /\b(on|enabled|active)\b/i.test(text);
		const hasOff = /\b(off|disabled|inactive)\b/i.test(text);
		if (hasOn && !hasOff) {
			return true;
		}
		if (hasOff && !hasOn) {
			return false;
		}
		return false;
	});
}

export async function setToggle(locator: Locator, desired: boolean): Promise<void> {
	const current = await isToggleOn(locator);
	if (current !== desired) {
		await locator.click();
		await expect.poll(() => isToggleOn(locator)).toBe(desired);
	}
}

export async function readTextareaOrText(locator: Locator): Promise<string> {
	await expect(locator).toBeAttached();
	const tagName = await locator.evaluate((el) => el.tagName);
	if (tagName === 'TEXTAREA' || tagName === 'INPUT') {
		return locator.inputValue();
	}
	return (await locator.textContent()) ?? '';
}

export async function readHealthReport(page: Page): Promise<HealthReportData> {
	const locator = page.getByTestId('health-report-json');
	await expect(locator).toBeAttached();
	let parsed: HealthReportData | null = null;
	await expect
		.poll(async () => {
			const raw = (await readTextareaOrText(locator)).trim();
			if (!raw) {
				return false;
			}
			try {
				const value = JSON.parse(raw) as unknown;
				if (value && typeof value === 'object' && !Array.isArray(value)) {
					parsed = value as HealthReportData;
					return true;
				}
				return false;
			} catch {
				return false;
			}
		})
		.toBe(true);

	if (!parsed) {
		throw new Error('Failed to parse HealthReport JSON from health-report-json');
	}
	return parsed;
}

export async function readHealthReportText(page: Page): Promise<string> {
	const locator = page.getByTestId('health-report-text');
	await expect(locator).toBeAttached();
	let text = '';
	await expect
		.poll(async () => {
			text = await readTextareaOrText(locator);
			return text.trim().length > 0;
		})
		.toBe(true);
	return text;
}

export function isValidIsoTimestamp(value: string): boolean {
	const match = ISO_TIMESTAMP_RE.exec(value);
	if (!match) {
		return false;
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6]);
	if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
		return false;
	}
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		return false;
	}
	if (match[7] !== 'Z') {
		const offsetHour = Number(match[8]);
		const offsetMinute = Number(match[9]);
		if (offsetHour > 23 || offsetMinute > 59) {
			return false;
		}
	}
	return !Number.isNaN(Date.parse(value));
}

function assertValidRefusalsMap(map: unknown, label: string): void {
	expect(map, `${label} must be a non-null object`).toBeTruthy();
	expect(typeof map, `${label} must be an object`).toBe('object');
	expect(Array.isArray(map), `${label} must not be an array`).toBe(false);
	for (const [code, count] of Object.entries(map as Record<string, unknown>)) {
		expect(code.length, `${label} refusal code must be non-empty`).toBeGreaterThan(0);
		expect(typeof count, `${label}[${code}] must be a number`).toBe('number');
		expect(Number.isFinite(count), `${label}[${code}] must be finite`).toBe(true);
		expect(count as number, `${label}[${code}] must be non-negative`).toBeGreaterThanOrEqual(0);
	}
}

function assertValidDriftEvents(events: unknown, label: string): void {
	expect(Array.isArray(events), `${label} must be an array`).toBe(true);
	for (const event of events as HealthDriftEventData[]) {
		expect(typeof event.at, `${label}[].at must be a string`).toBe('string');
		expect(isValidIsoTimestamp(event.at), `${label}[].at must be a valid ISO-8601 date`).toBe(true);
		expect(['slot', 'capability']).toContain(event.kind);
		expect(typeof event.symbol).toBe('string');
		expect(Array.isArray(event.details)).toBe(true);
		if (event.location !== undefined) {
			expect(typeof event.location).toBe('string');
		}
	}
}

export function assertValidHealthReportShape(report: HealthReportData): void {
	expect(report.graft).toBe(1);
	expect(typeof report.host).toBe('string');
	expect(report.host.trim().length).toBeGreaterThan(0);
	expect(typeof report.generatedAt).toBe('string');
	expect(isValidIsoTimestamp(report.generatedAt), `Invalid generatedAt: ${report.generatedAt}`).toBe(
		true,
	);
	expect(typeof report.safeMode).toBe('boolean');
	assertValidRefusalsMap(report.refusalsByCode, 'report.refusalsByCode');
	assertValidDriftEvents(report.driftEvents, 'report.driftEvents');
	expect(Array.isArray(report.customizations)).toBe(true);
	for (const item of report.customizations) {
		expect(typeof item.id).toBe('string');
		expect(item.id.trim().length).toBeGreaterThan(0);
		expect(typeof item.status).toBe('string');
		expect(item.status.trim().length).toBeGreaterThan(0);
		expect(typeof item.serving).toBe('boolean');
		assertValidRefusalsMap(item.refusalsByCode, `customizations[${item.id}].refusalsByCode`);
		if (item.driftEvents !== undefined) {
			assertValidDriftEvents(item.driftEvents, `customizations[${item.id}].driftEvents`);
		}
	}
}

export function assertDriftLocationsScrubbed(report: HealthReportData): void {
	const allEvents = [
		...report.driftEvents,
		...report.customizations.flatMap((item) => item.driftEvents ?? []),
	];
	for (const event of allEvents) {
		if (event.location !== undefined) {
			expect(event.location, 'driftEvent.location must not contain query string').not.toContain('?');
			expect(event.location, 'driftEvent.location must not contain fragment').not.toContain('#');
			expect(
				event.location,
				'driftEvent.location must not contain credentials or email (@)',
			).not.toContain('@');
		}
	}
}

export function assertValidHealthReportText(text: string, report: HealthReportData): void {
	expect(text).toContain(`Graft health on ${report.host}`);
	expect(text).toContain('Generated:');
	expect(text).toContain(report.safeMode ? SAFE_MODE_ON_TEXT : SAFE_MODE_OFF_TEXT);
	expect(text).toContain('Refusals:');
	expect(text).toContain('Customizations');
}

export function totalRefusals(report: HealthReportData): number {
	return Object.values(report.refusalsByCode).reduce(
		(sum, value) => (Number.isFinite(value) && value > 0 ? sum + value : sum),
		0,
	);
}

export function refusalCountMatching(report: HealthReportData, pattern: RegExp): number {
	let topLevelTotal = 0;
	if (report.refusalsByCode && typeof report.refusalsByCode === 'object') {
		for (const [code, count] of Object.entries(report.refusalsByCode)) {
			if (pattern.test(code) && Number.isFinite(count) && count > 0) {
				topLevelTotal += count;
			}
		}
	}
	if (topLevelTotal > 0) {
		return topLevelTotal;
	}

	let itemTotal = 0;
	for (const item of report.customizations) {
		if (!item.refusalsByCode || typeof item.refusalsByCode !== 'object') {
			continue;
		}
		for (const [code, count] of Object.entries(item.refusalsByCode)) {
			if (pattern.test(code) && Number.isFinite(count) && count > 0) {
				itemTotal += count;
			}
		}
	}
	return itemTotal;
}

export async function readRemixBundle(page: Page): Promise<CustomizationBundleData> {
	const textarea = page.getByTestId('remix-json-textarea');
	await expect(textarea).toBeAttached();
	let parsed: CustomizationBundleData | null = null;
	await expect
		.poll(async () => {
			const raw = (await readTextareaOrText(textarea)).trim();
			if (!raw) {
				return false;
			}
			try {
				const value = JSON.parse(raw) as unknown;
				if (value && typeof value === 'object' && !Array.isArray(value)) {
					parsed = value as CustomizationBundleData;
					return true;
				}
				return false;
			} catch {
				return false;
			}
		})
		.toBe(true);

	if (!parsed) {
		throw new Error('Failed to parse CustomizationBundle JSON from remix-json-textarea');
	}
	return parsed;
}

export function assertValidCustomizationBundle(bundle: CustomizationBundleData): void {
	expect(bundle.graft).toBe(1);
	expect(bundle.kind).toBe('customization');
	expect(typeof bundle.title).toBe('string');
	expect(bundle.title.trim().length).toBeGreaterThan(0);
	expect(bundle.spec).toBeTruthy();
	expect(typeof bundle.spec.source).toBe('string');
	expect(bundle.spec.source.trim().length).toBeGreaterThan(0);
	expect(bundle.spec.manifest).toBeTruthy();
	expect(typeof bundle.spec.manifest).toBe('object');
	expect(typeof bundle.spec.hash).toBe('string');
	expect(bundle.spec.hash).toMatch(SHA256_HASH_RE);
	expect(Array.isArray(bundle.builds)).toBe(true);
	expect(bundle.builds.length).toBeGreaterThan(0);
}

function assertSafePlainObject(
	value: unknown,
	allowedKeys: ReadonlySet<string>,
	label: string,
): Record<string, unknown> {
	expect(
		typeof value === 'object' && value !== null && !Array.isArray(value),
		`${label} must be a non-null object`,
	).toBe(true);
	const obj = value as Record<string, unknown>;
	const proto = Object.getPrototypeOf(obj);
	expect(proto === Object.prototype || proto === null, `${label} must be a plain object`).toBe(
		true,
	);
	for (const key of Object.getOwnPropertyNames(obj)) {
		expect(UNSAFE_KEYS.has(key), `${label} contains unsafe key "${key}"`).toBe(false);
	}
	for (const key of Object.keys(obj)) {
		expect(allowedKeys.has(key), `${label} contains unknown key "${key}"`).toBe(true);
	}
	return obj;
}

export function assertValidForkProvenance(
	bundle: CustomizationBundleData,
	expectedUpstreamHash?: string,
): void {
	expect(bundle.provenance).toBeDefined();
	const provenance = assertSafePlainObject(
		bundle.provenance,
		ALLOWED_PROVENANCE_KEYS,
		'bundle.provenance',
	);

	if (provenance.createdAt !== undefined) {
		expect(typeof provenance.createdAt).toBe('string');
		expect(
			isValidIsoTimestamp(provenance.createdAt as string),
			`Invalid provenance.createdAt: ${String(provenance.createdAt)}`,
		).toBe(true);
	}

	expect(provenance.forkedFrom).toBeDefined();
	const forkedFrom = assertSafePlainObject(
		provenance.forkedFrom,
		ALLOWED_FORK_SOURCE_KEYS,
		'bundle.provenance.forkedFrom',
	);

	expect(typeof forkedFrom.hash).toBe('string');
	expect(forkedFrom.hash as string).toMatch(SHA256_HASH_RE);
	if (expectedUpstreamHash) {
		expect(forkedFrom.hash).toBe(expectedUpstreamHash);
	}

	if (forkedFrom.url !== undefined) {
		const rawUrl = forkedFrom.url;
		expect(typeof rawUrl, 'provenance.forkedFrom.url must be a string').toBe('string');
		const urlStr = rawUrl as string;
		expect(urlStr.length, 'provenance.forkedFrom.url must be non-empty').toBeGreaterThan(0);
		expect(urlStr, 'provenance.forkedFrom.url must not have leading/trailing whitespace').toBe(
			urlStr.trim(),
		);
		expect(ASCII_CONTROL_CHARS_RE.test(urlStr), 'provenance.forkedFrom.url has control chars').toBe(
			false,
		);
		expect(HTTP_SCHEME_PREFIX_RE.test(urlStr), 'provenance.forkedFrom.url must use http(s)').toBe(
			true,
		);
		const parsed = new URL(urlStr);
		expect(parsed.protocol === 'http:' || parsed.protocol === 'https:').toBe(true);
		const hasCredentials =
			parsed.username !== '' ||
			parsed.password !== '' ||
			/^https?:\/\/[^/?#\\]*@/i.test(urlStr);
		expect(
			hasCredentials,
			'provenance.forkedFrom.url must not contain embedded credentials',
		).toBe(false);
	}

	if (forkedFrom.specId !== undefined) {
		expect(typeof forkedFrom.specId).toBe('string');
		expect((forkedFrom.specId as string).trim().length).toBeGreaterThan(0);
	}

	if (forkedFrom.title !== undefined) {
		expect(typeof forkedFrom.title).toBe('string');
		expect((forkedFrom.title as string).trim().length).toBeGreaterThan(0);
	}
}

export async function expectRemixVerified(page: Page, previousStatus?: string): Promise<string> {
	const statusLocator = page.getByTestId('remix-status');
	const prev = previousStatus?.trim();
	let matched = '';
	await expect
		.poll(async () => {
			const text = (await readTextareaOrText(statusLocator)).trim();
			if (!text || (prev !== undefined && text === prev)) {
				return false;
			}
			if (REMIX_ERROR_RE.test(text) || !REMIX_VERIFY_SUCCESS_RE.test(text)) {
				return false;
			}
			matched = text;
			return true;
		})
		.toBe(true);
	return matched;
}

export async function expectRemixActivated(page: Page, previousStatus?: string): Promise<string> {
	const statusLocator = page.getByTestId('remix-status');
	const prev = previousStatus?.trim();
	let matched = '';
	await expect
		.poll(async () => {
			const text = (await readTextareaOrText(statusLocator)).trim();
			if (!text || (prev !== undefined && text === prev)) {
				return false;
			}
			if (REMIX_ERROR_RE.test(text) || !REMIX_ACTIVATE_SUCCESS_RE.test(text)) {
				return false;
			}
			matched = text;
			return true;
		})
		.toBe(true);
	return matched;
}

export async function expectRemixRejected(page: Page, previousStatus?: string): Promise<string> {
	const statusLocator = page.getByTestId('remix-status');
	const prev = previousStatus?.trim();
	let matched = '';
	await expect
		.poll(async () => {
			const text = (await readTextareaOrText(statusLocator)).trim();
			if (!text || (prev !== undefined && text === prev)) {
				return false;
			}
			if (!REMIX_ERROR_RE.test(text) || REMIX_ACTIVATE_SUCCESS_RE.test(text)) {
				return false;
			}
			matched = text;
			return true;
		})
		.toBe(true);
	return matched;
}

export interface RemixActivationRefusalOptions {
	previousNonErrorStatus?: string;
	forbiddenSpecHash?: string;
	expectedServingIds?: string[];
}

export async function expectRemixActivationRefused(
	page: Page,
	options: RemixActivationRefusalOptions = {},
): Promise<void> {
	const activateBtn = page.getByTestId('remix-activate-button');
	const statusLocator = page.getByTestId('remix-status');
	if (await activateBtn.isEnabled()) {
		await activateBtn.click();
		if (options.previousNonErrorStatus !== undefined) {
			await expectRemixRejected(page, options.previousNonErrorStatus);
		} else {
			// Wait for any async activate attempt to settle so stale verify-error text cannot mask a false activation.
			await page.waitForTimeout(350);
			await expect
				.poll(async () => {
					const text = (await readTextareaOrText(statusLocator)).trim();
					return (
						text.length > 0 &&
						REMIX_ERROR_RE.test(text) &&
						!REMIX_ACTIVATE_SUCCESS_RE.test(text)
					);
				})
				.toBe(true);
		}
	}
	const report = await readHealthReport(page);
	assertValidHealthReportShape(report);
	if (options.forbiddenSpecHash) {
		expect(
			report.customizations.every((c) => c.specHash !== options.forbiddenSpecHash),
			`Forbidden specHash ${options.forbiddenSpecHash} must not appear in HealthReport`,
		).toBe(true);
	}
	if (options.expectedServingIds) {
		expect(
			report.customizations
				.filter((c) => c.serving)
				.map((c) => c.id)
				.sort(),
		).toEqual([...options.expectedServingIds].sort());
	}
}

export async function waitForActivityUpdate(page: Page, beforeActivity: string): Promise<string> {
	const activityList = page.getByTestId('activity-list');
	await expect(activityList).toBeVisible();
	const prev = beforeActivity.trim();
	let latest = '';
	await expect
		.poll(async () => {
			const current = await readComposedText(activityList);
			if (current.length > 0 && current !== prev) {
				latest = current;
				return true;
			}
			return false;
		})
		.toBe(true);
	return latest;
}

export async function expectUndoSucceeded(page: Page, beforeUndoStatus?: string): Promise<string> {
	const undoStatus = page.getByTestId('undo-status');
	const prev = beforeUndoStatus?.trim();
	let statusText = '';
	await expect
		.poll(async () => {
			const text = (await readTextareaOrText(undoStatus)).trim();
			if (!text || (prev !== undefined && text === prev)) {
				return false;
			}
			if (UNDO_SUCCESS_RE.test(text) || UNDO_ERROR_RE.test(text)) {
				statusText = text;
				return true;
			}
			return false;
		})
		.toBe(true);
	expect(statusText).not.toMatch(UNDO_ERROR_RE);
	expect(statusText).toMatch(UNDO_SUCCESS_RE);
	return statusText;
}

export async function expectSlotDoesNotContainText(slot: Locator, text: string): Promise<void> {
	if ((await slot.count()) === 0) {
		return;
	}
	await expect(slot).not.toContainText(text);
}

export async function assertSlotHasShadowRoot(slot: Locator): Promise<void> {
	await expect(slot).toBeVisible();
	await expect
		.poll(async () =>
			slot.evaluate((el) => {
				if (el.shadowRoot) {
					return true;
				}
				const descendants = Array.from(el.querySelectorAll('*'));
				return descendants.some((node) => Boolean(node.shadowRoot));
			}),
		)
		.toBe(true);
}

export async function findTaskWriteButton(page: Page): Promise<Locator | null> {
	const slot = page.getByTestId('slot-board-sidebar');
	const buttons = slot.getByRole('button');
	const count = await buttons.count();
	let fallback: Locator | null = null;

	for (let i = 0; i < count; i += 1) {
		const candidate = buttons.nth(i);
		const visible = await candidate.isVisible();
		if (!visible) {
			continue;
		}
		const enabled = await candidate.isEnabled();
		if (!enabled) {
			continue;
		}
		const rawText = ((await candidate.textContent()) ?? '').trim();
		const label = rawText || ((await candidate.getAttribute('aria-label')) ?? '').trim();
		if (TASK_WRITE_LABEL_RE.test(label)) {
			return candidate;
		}
		if (!fallback && !TASK_UTILITY_LABEL_RE.test(label)) {
			fallback = candidate;
		}
	}

	return fallback;
}

export async function triggerTaskActionInQueue(page: Page): Promise<string> {
	let button: Locator | null = null;
	await expect
		.poll(async () => {
			button = await findTaskWriteButton(page);
			return button !== null;
		})
		.toBe(true);

	if (!button) {
		throw new Error('Expected an enabled write action button inside slot-board-sidebar');
	}
	const target: Locator = button;
	const rawText = ((await target.textContent()) ?? '').trim();
	const label = rawText || ((await target.getAttribute('aria-label')) ?? '').trim();
	await target.click();
	return label;
}

export async function assertViewerCannotWrite(
	page: Page,
	expectedTaskTitle?: string,
): Promise<'hidden-or-disabled' | 'gateway-refused'> {
	if (expectedTaskTitle !== undefined) {
		await expect(page.getByTestId('slot-board-sidebar')).toContainText(expectedTaskTitle);
	}
	// Allow any async role-change re-render of slot-board-sidebar to settle.
	await page.waitForTimeout(250);

	const beforeRefusals = refusalCountMatching(
		await readHealthReport(page),
		PERMISSION_REFUSAL_CODE_RE,
	);

	let button = await findTaskWriteButton(page);
	if (!button) {
		// Brief confirmation pass so a transient unmount/remount cannot mask a clickable button.
		await page.waitForTimeout(150);
		button = await findTaskWriteButton(page);
		if (!button) {
			return 'hidden-or-disabled';
		}
	}

	try {
		await button.click({ timeout: 3000 });
	} catch {
		// If the button detached/disabled during async role re-render, confirm no write button remains.
		await expect.poll(async () => (await findTaskWriteButton(page)) === null).toBe(true);
		return 'hidden-or-disabled';
	}

	await expect
		.poll(async () =>
			refusalCountMatching(await readHealthReport(page), PERMISSION_REFUSAL_CODE_RE),
		)
		.toBeGreaterThan(beforeRefusals);

	return 'gateway-refused';
}

export async function findAiTriageButton(page: Page): Promise<Locator | null> {
	const slot = page.getByTestId('slot-workspace-panel');
	const buttons = slot.getByRole('button');
	const count = await buttons.count();
	let fallback: Locator | null = null;

	for (let i = 0; i < count; i += 1) {
		const candidate = buttons.nth(i);
		const visible = await candidate.isVisible();
		if (!visible) {
			continue;
		}
		const enabled = await candidate.isEnabled();
		if (!enabled) {
			continue;
		}
		const rawText = ((await candidate.textContent()) ?? '').trim();
		const label = rawText || ((await candidate.getAttribute('aria-label')) ?? '').trim();
		if (AI_TRIAGE_LABEL_RE.test(label)) {
			return candidate;
		}
		if (!fallback) {
			fallback = candidate;
		}
	}

	return fallback;
}

export interface TriggerAiTriageOptions {
	buttonWaitMs?: number;
}

export async function triggerAiTriageAction(
	page: Page,
	options: TriggerAiTriageOptions = {},
): Promise<boolean> {
	const slot = page.getByTestId('slot-workspace-panel');
	await expect(slot).toBeVisible();
	await expect
		.poll(async () => {
			if ((await findAiTriageButton(page)) !== null) {
				return true;
			}
			return (await readComposedText(slot)).length > 0;
		})
		.toBe(true);

	const waitMs = options.buttonWaitMs ?? 2500;
	const deadline = Date.now() + waitMs;
	let button = await findAiTriageButton(page);
	while (!button && Date.now() < deadline) {
		await page.waitForTimeout(100);
		button = await findAiTriageButton(page);
	}
	if (!button) {
		return false;
	}

	try {
		await button.click({ timeout: 5000 });
		return true;
	} catch {
		const retried = await findAiTriageButton(page);
		if (!retried) {
			return false;
		}
		await retried.click({ timeout: 5000 });
		return true;
	}
}

export async function withTwoTabs<T>(
	context: BrowserContext,
	fn: (tab1: Page, tab2: Page) => Promise<T>,
): Promise<T> {
	const tab1 = await context.newPage();
	let tab2: Page | undefined;
	try {
		tab2 = await context.newPage();
		return await fn(tab1, tab2);
	} finally {
		await Promise.allSettled([
			...(tab2 && !tab2.isClosed() ? [tab2.close()] : []),
			...(!tab1.isClosed() ? [tab1.close()] : []),
		]);
	}
}
