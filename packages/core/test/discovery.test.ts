import { describe, expect, it } from 'vitest';
import { formatDiscoveryGuide, type DiscoveryDocument } from '../src/index.ts';

describe('formatDiscoveryGuide', () => {
	it('renders plain-English orientation for an administrator', () => {
		const doc: DiscoveryDocument = {
			graft: 1,
			host: 'wordpress',
			hostVersion: '7.1.5',
			siteUrl: 'https://newsroom.example/',
			surface: {
				hash: 'sha256:abc123',
				slots: [{ id: 'dashboard.widget', title: 'Dashboard widget', kind: 'owned' }],
				scopes: [{ id: 'posts:read', title: 'Read posts' }],
			},
			policy: {
				managedBy: 'Lumen Studio',
				authoring: true,
				safeMode: false,
			},
			user: {
				role: 'admin',
				roles: ['administrator'],
			},
			endpoints: [{ method: 'GET', path: '/graft/v1/specs', description: 'List customizations' }],
			mcpAbilities: [{ name: 'graft/describe-surface', description: 'Return the site surface' }],
		};

		const text = formatDiscoveryGuide(doc);
		expect(text).toContain('Graft on wordpress 7.1.5 (https://newsroom.example/)');
		expect(text).toContain('Surface: sha256:abc123');
		expect(text).toContain('managed by Lumen Studio');
		expect(text).toContain('Signed in as: administrator');
		expect(text).toContain('- dashboard.widget: Dashboard widget (owned)');
		expect(text).toContain('- posts:read: Read posts');
		expect(text).toContain('- GET /graft/v1/specs — List customizations');
		expect(text).toContain('- graft/describe-surface — Return the site surface');
		expect(text).toContain('Site-wide activation and non-self-service permission grants require human approval');
		expect(text).toContain('activate automatically when a verified build is attached');
	});

	it('includes self-service scopes, remaining daily budget, and safe mode notice for personal authors', () => {
		const doc: DiscoveryDocument = {
			graft: 1,
			host: 'wordpress',
			surface: null,
			policy: {
				authoring: true,
				safeMode: true,
			},
			user: {
				role: 'personal',
				roles: ['editor'],
				selfServiceScopes: ['posts:read'],
				dailyGenerateRemaining: 24,
			},
			endpoints: [],
		};

		const text = formatDiscoveryGuide(doc);
		expect(text).toContain('Surface: none recorded yet');
		expect(text).toContain('safe mode is ON');
		expect(text).toContain('Signed in as: personal author (customizations served only to you; site administrators can still inspect stored specs and builds).');
		expect(text).toContain('Self-service scopes (live once checks pass): posts:read.');
		expect(text).toContain('Remaining AI draft/build requests today: 24.');
	});
});
