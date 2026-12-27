/**
 * Host-agnostic agent discovery document and plain-English guide formatter
 * (ADR 0022). Gives external agents and operators a single orientation view of
 * a Graft host: its surface, policy, user permissions, REST endpoints, and MCP
 * tools.
 */

export interface DiscoveryEndpoint {
	method: string;
	path: string;
	description: string;
}

export interface DiscoveryAbility {
	name: string;
	description: string;
}

export interface DiscoverySurface {
	hash: string;
	slots: Array<{ id: string; title: string; kind?: string }>;
	scopes: Array<{ id: string; title: string }>;
}

export interface DiscoveryPolicy {
	managedBy?: string | null;
	authoring: boolean;
	imports?: boolean;
	safeMode?: boolean;
	slots?: string[] | null;
	scopes?: string[] | null;
	triggers?: boolean | string[] | null;
}

export interface DiscoveryUser {
	role: 'admin' | 'personal';
	roles?: string[];
	selfServiceScopes?: string[];
	dailyGenerateRemaining?: number | null;
}

export interface DiscoveryDocument {
	graft: 1;
	host: string;
	hostVersion?: string;
	siteUrl?: string;
	surface?: DiscoverySurface | null;
	policy: DiscoveryPolicy;
	user?: DiscoveryUser;
	endpoints: DiscoveryEndpoint[];
	mcpAbilities?: DiscoveryAbility[];
	notes?: string[];
}

/**
 * Formats a DiscoveryDocument as concise plain English suitable for `text/plain`
 * HTTP responses and `graft site discover`.
 */
export function formatDiscoveryGuide(doc: DiscoveryDocument): string {
	const lines: string[] = [];
	const hostLabel = doc.hostVersion ? `${doc.host} ${doc.hostVersion}` : doc.host;
	lines.push(`Graft on ${hostLabel}${doc.siteUrl ? ` (${doc.siteUrl})` : ''}`);

	if (doc.surface) {
		lines.push(`Surface: ${doc.surface.hash}`);
	} else {
		lines.push('Surface: none recorded yet');
	}

	const flags: string[] = [];
	if (doc.policy.safeMode) {
		flags.push('safe mode is ON (no customization is served or run)');
	}
	flags.push(doc.policy.authoring ? 'authoring allowed' : 'authoring disabled by site policy');
	if (doc.policy.managedBy) {
		flags.push(`managed by ${doc.policy.managedBy}`);
	}
	lines.push(`Policy: ${flags.join('; ')}.`);

	if (doc.user) {
		const roleText =
			doc.user.role === 'admin'
				? 'administrator (site-wide and personal customizations)'
				: 'personal author (customizations served only to you; site administrators can still inspect stored specs and builds)';
		lines.push(`Signed in as: ${roleText}.`);
		if (doc.user.role === 'personal') {
			const selfService = doc.user.selfServiceScopes ?? [];
			lines.push(
				selfService.length > 0
					? `Self-service scopes (live once checks pass): ${selfService.join(', ')}.`
					: 'Self-service scopes: none (all personal customizations need administrator approval).',
			);
			if (typeof doc.user.dailyGenerateRemaining === 'number') {
				lines.push(`Remaining AI draft/build requests today: ${doc.user.dailyGenerateRemaining}.`);
			}
		}
	}

	if (doc.surface && doc.surface.slots.length > 0) {
		lines.push('', 'Slots:');
		for (const slot of doc.surface.slots) {
			lines.push(`- ${slot.id}: ${slot.title}${slot.kind ? ` (${slot.kind})` : ''}`);
		}
	}

	if (doc.surface && doc.surface.scopes.length > 0) {
		lines.push('', 'Permission scopes:');
		for (const scope of doc.surface.scopes) {
			lines.push(`- ${scope.id}: ${scope.title}`);
		}
	}

	if (doc.endpoints.length > 0) {
		lines.push('', 'REST endpoints:');
		for (const ep of doc.endpoints) {
			lines.push(`- ${ep.method} ${ep.path} — ${ep.description}`);
		}
	}

	if (doc.mcpAbilities && doc.mcpAbilities.length > 0) {
		lines.push('', 'MCP abilities:');
		for (const ability of doc.mcpAbilities) {
			lines.push(`- ${ability.name} — ${ability.description}`);
		}
	}

	if (doc.notes && doc.notes.length > 0) {
		lines.push('');
		for (const note of doc.notes) {
			lines.push(note);
		}
	}

	lines.push(
		'',
		'Site-wide activation and non-self-service permission grants require human approval in the host admin. Eligible personal customizations using only self-service scopes with no triggers activate automatically when a verified build is attached.',
	);
	return lines.join('\n') + '\n';
}
