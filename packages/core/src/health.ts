/**
 * Host-agnostic health report contract and plain-English formatter.
 * Mirrors `discovery.ts` so operators, options UIs, and external agents (via
 * REST or MCP/WebMCP) share one PII-scrubbed observability shape across hosts.
 */

export interface HealthReason {
	code: string;
	message: string;
}

export interface HealthDriftEvent {
	at: string;
	kind: 'slot' | 'capability';
	symbol: string;
	/** Origin + pathname only (query, fragment, and credentials scrubbed). */
	location?: string;
	details: string[];
}

export interface HealthTriggerFailure {
	at: string;
	trigger: string;
	/** Refusal or failure code when available. */
	code?: string;
	message: string;
	paused?: boolean;
}

export interface HealthCheckAuditSummary {
	errors: number;
	warnings: number;
	/** Diagnostic codes (e.g. `check-audience-gap`, `check-write-state-unverified`). */
	codes: string[];
}

export interface CustomizationHealth {
	id: string;
	title?: string;
	version?: number;
	specHash?: string;
	buildHash?: string;
	/** Lifecycle or host status, e.g. 'active' | 'needs_approval' | 'suspended' | 'draft' | 'staged'. */
	status: string;
	/** Whether the customization is currently serving to viewers. */
	serving: boolean;
	/** Present when `serving` is false (aligns with host `not_served_reason`). */
	notServedReason?: HealthReason | null;
	/** Gateway refusal counts grouped by refusal code (e.g. `{ graft_not_granted: 2 }`). */
	refusalsByCode: Record<string, number>;
	/** Recent drift events affecting this customization or its surface symbols. */
	driftEvents?: HealthDriftEvent[];
	/** Recent trigger failures for this customization. */
	triggerFailures?: HealthTriggerFailure[];
	/** Summary of `auditChecks()` findings. */
	checkAudit?: HealthCheckAuditSummary;
}

export interface HealthReport {
	graft: 1;
	host: string;
	hostVersion?: string;
	/** ISO-8601 timestamp when the report was generated. */
	generatedAt: string;
	surfaceHash?: string | null;
	safeMode: boolean;
	triggersPaused?: boolean;
	/** Aggregate gateway refusals across all customizations, grouped by refusal code. */
	refusalsByCode: Record<string, number>;
	/** Host-level drift events not tied to a single customization (locations scrubbed). */
	driftEvents: HealthDriftEvent[];
	customizations: CustomizationHealth[];
	notes?: string[];
}

const AUTHORITY_CREDS = /^((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/)[^/?#]*@/;
const NESTED_URL_SCHEMES = new Set(['blob:', 'view-source:', 'filesystem:']);
const MAX_SCRUB_DEPTH = 4;

function scrubHealthLocationInner(rawUrl: string, depth: number): string {
	const trimmed = rawUrl.trim();
	if (trimmed.length === 0 || depth > MAX_SCRUB_DEPTH) {
		return '';
	}
	try {
		const parsed = new URL(trimmed);
		if (NESTED_URL_SCHEMES.has(parsed.protocol)) {
			const innerRaw = trimmed.slice(parsed.protocol.length);
			const inner = scrubHealthLocationInner(innerRaw, depth + 1);
			return inner.length > 0 ? `${parsed.protocol}${inner}` : '';
		}
		if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
			return `${parsed.origin}${parsed.pathname}`;
		}
		if (parsed.origin !== 'null') {
			return `${parsed.origin}${parsed.pathname}`;
		}
		// Opaque-origin schemes (file:, about:, mailto:, custom:): strip credentials, query, fragment.
		const withoutFragOrQuery = trimmed.split('#', 1)[0]!.split('?', 1)[0]!;
		return withoutFragOrQuery.replace(AUTHORITY_CREDS, '$1');
	} catch {
		const colon = trimmed.indexOf(':');
		if (colon > 0) {
			const scheme = trimmed.slice(0, colon + 1).toLowerCase();
			if (NESTED_URL_SCHEMES.has(scheme)) {
				const inner = scrubHealthLocationInner(trimmed.slice(colon + 1), depth + 1);
				return inner.length > 0 ? `${scheme}${inner}` : '';
			}
		}
		const withoutFragOrQuery = trimmed.split('#', 1)[0]!.split('?', 1)[0]!;
		return withoutFragOrQuery.replace(AUTHORITY_CREDS, '$1');
	}
}

/**
 * Strips query parameters, fragments, and URL credentials (userinfo) so
 * HealthReports never leak tokens, session ids, or PII in location fields.
 */
export function scrubHealthLocation(rawUrl: string): string {
	return scrubHealthLocationInner(rawUrl, 0);
}

function formatRefusals(refusalsByCode: Record<string, number>): string | undefined {
	const entries = Object.entries(refusalsByCode)
		.filter(([, count]) => typeof count === 'number' && Number.isFinite(count) && count > 0)
		.sort(([a], [b]) => a.localeCompare(b));
	if (entries.length === 0) {
		return undefined;
	}
	return entries.map(([code, count]) => `${code}=${count}`).join(', ');
}

function formatDriftLine(event: HealthDriftEvent, indent: string): string {
	const scrubbed = event.location ? scrubHealthLocation(event.location) : '';
	const loc = scrubbed.length > 0 ? ` (${scrubbed})` : '';
	const detailText = event.details.length > 0 ? `: ${event.details.join('; ')}` : '';
	return `${indent}- [${event.at}] ${event.kind} ${event.symbol}${loc}${detailText}`;
}

/**
 * Formats a HealthReport as concise plain English suitable for operators,
 * options panels, and agent tool responses. Always ends with a trailing newline.
 */
export function formatHealthReport(report: HealthReport): string {
	const lines: string[] = [];
	const hostLabel = report.hostVersion ? `${report.host} ${report.hostVersion}` : report.host;
	lines.push(`Graft health on ${hostLabel}`);
	lines.push(`Generated: ${report.generatedAt}`);

	if (report.surfaceHash !== undefined) {
		lines.push(`Surface: ${report.surfaceHash ?? 'none recorded'}`);
	}

	lines.push(`Safe mode: ${report.safeMode ? 'ON (no customization is served or run)' : 'off'}`);
	if (report.triggersPaused !== undefined) {
		lines.push(`Triggers: ${report.triggersPaused ? 'paused' : 'active'}`);
	}

	const aggregateRefusals = formatRefusals(report.refusalsByCode);
	lines.push(`Refusals: ${aggregateRefusals ?? 'none'}`);

	if (report.driftEvents.length > 0) {
		lines.push('', `Drift events (${report.driftEvents.length}):`);
		for (const event of report.driftEvents) {
			lines.push(formatDriftLine(event, ''));
		}
	}

	if (report.customizations.length === 0) {
		lines.push('', 'Customizations: none');
	} else {
		const servingCount = report.customizations.filter((c) => c.serving).length;
		lines.push('', `Customizations (${servingCount}/${report.customizations.length} serving):`);
		for (const item of report.customizations) {
			const title = item.title ? ` (${item.title})` : '';
			const version = item.version !== undefined ? ` v${item.version}` : '';
			lines.push(`- ${item.id}${title}${version}: ${item.status}, ${item.serving ? 'serving' : 'not serving'}`);

			if (!item.serving && item.notServedReason) {
				lines.push(`  Not served: [${item.notServedReason.code}] ${item.notServedReason.message}`);
			}

			const refusals = formatRefusals(item.refusalsByCode);
			if (refusals) {
				lines.push(`  Refusals: ${refusals}`);
			}

			if (item.driftEvents && item.driftEvents.length > 0) {
				lines.push('  Drift events:');
				for (const event of item.driftEvents) {
					lines.push(formatDriftLine(event, '  '));
				}
			}

			if (item.triggerFailures && item.triggerFailures.length > 0) {
				lines.push('  Trigger failures:');
				for (const failure of item.triggerFailures) {
					const code = failure.code ? ` [${failure.code}]` : '';
					const paused = failure.paused ? ' (paused)' : '';
					lines.push(`  - [${failure.at}] ${failure.trigger}${code}: ${failure.message}${paused}`);
				}
			}

			if (item.checkAudit) {
				const codes = item.checkAudit.codes.length > 0 ? ` (${item.checkAudit.codes.join(', ')})` : '';
				lines.push(`  Check audit: ${item.checkAudit.errors} error(s), ${item.checkAudit.warnings} warning(s)${codes}`);
			}
		}
	}

	if (report.notes && report.notes.length > 0) {
		lines.push('');
		for (const note of report.notes) {
			lines.push(note);
		}
	}

	return lines.join('\n') + '\n';
}
