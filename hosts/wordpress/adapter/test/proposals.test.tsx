// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diffSpecLines, forkSpecSource, ProposalsPanel, type ProposalRecord } from '../src/client/proposals.tsx';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(node: React.ReactElement) {
	container = document.createElement('div');
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(node);
	});
	return container;
}

afterEach(() => {
	if (root) {
		act(() => {
			root!.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
});

const baseSpec = `---
graft: 1
id: review-queue
host: wordpress
mount:
  slot: admin.page
  menu: { parent: posts, title: Review queue }
permissions:
  - posts:read
---

# Review queue

Lists pending posts.
`;

const editedSpec = baseSpec.replace('- posts:read', '- posts:read\n  - posts.status:write').replace('Lists pending posts.', 'Lists pending posts with one-click approve.');

const sampleProposal: ProposalRecord = {
	id: 42,
	status: 'open',
	title: 'Review queue',
	spec_id: 'review-queue',
	target_spec_id: 'review-queue',
	from_spec_id: null,
	note: 'Add quick approve button for editors.',
	source: editedSpec,
	manifest: { id: 'review-queue', permissions: ['posts:read', 'posts.status:write'], mount: { slot: 'admin.page' } },
	hash: 'sha256:abc',
	base_version: 1,
	base_source: baseSpec,
	base_permissions: ['posts:read'],
	new_scopes: ['posts.status:write'],
	author: 2,
	author_name: 'Edna',
	created_at: '2026-12-26T12:00:00Z',
	decided_at: null,
	decided_by: null,
	decided_by_name: '',
	decision_note: null,
	created_version: null,
};

describe('diffSpecLines', () => {
	it('computes unchanged, removed, and added lines cleanly', () => {
		const diff = diffSpecLines('a\nb\nc', 'a\nb2\nc\nd');
		expect(diff).toEqual([
			{ kind: 'same', text: 'a' },
			{ kind: 'remove', text: 'b' },
			{ kind: 'add', text: 'b2' },
			{ kind: 'same', text: 'c' },
			{ kind: 'add', text: 'd' },
		]);
	});
});

describe('forkSpecSource', () => {
	it('rewrites frontmatter id with a unique -fork suffix', () => {
		const first = forkSpecSource(baseSpec);
		expect(first).toContain('id: review-queue-fork');
		expect(first).not.toContain('id: review-queue\n');

		const second = forkSpecSource(baseSpec, ['review-queue-fork']);
		expect(second).toContain('id: review-queue-fork-2');
	});
});

describe('ProposalsPanel', () => {
	it('renders open proposals with new permission highlights, diff, and accept/decline actions for admins', async () => {
		const fetchProposals = vi.fn().mockResolvedValue([sampleProposal]);
		const onAcceptProposal = vi.fn().mockResolvedValue({
			proposal: { ...sampleProposal, status: 'accepted' },
			version: { spec_id: 'review-queue', version: 2, state: 'draft', source: editedSpec },
		});
		const onAccepted = vi.fn();

		const el = render(
			<ProposalsPanel
				admin={true}
				scopes={{ 'posts:read': 'Read posts', 'posts.status:write': 'Change post status' }}
				fetchProposals={fetchProposals}
				onAcceptProposal={onAcceptProposal}
				onAccepted={onAccepted}
			/>,
		);
		await act(async () => {
			await Promise.resolve();
		});

		expect(el.querySelector('[data-graft-proposal="42"]')).not.toBeNull();
		expect(el.querySelector('[data-graft-proposal-new-scopes]')?.textContent).toContain('Change post status');
		expect(el.querySelector('[data-graft-proposal-diff]')?.textContent).toContain('+   - posts.status:write');

		const acceptBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Accept as draft');
		expect(acceptBtn).toBeDefined();
		await act(async () => {
			acceptBtn!.click();
			await Promise.resolve();
		});
		expect(onAcceptProposal).toHaveBeenCalledWith(42);
		expect(onAccepted).toHaveBeenCalledTimes(1);
	});

	it('lets non-admin authors withdraw their own open proposals', async () => {
		const fetchProposals = vi.fn().mockResolvedValue([sampleProposal]);
		const onWithdrawProposal = vi.fn().mockResolvedValue({ ...sampleProposal, status: 'withdrawn' });

		const el = render(
			<ProposalsPanel
				admin={false}
				scopes={{ 'posts:read': 'Read posts', 'posts.status:write': 'Change post status' }}
				fetchProposals={fetchProposals}
				onWithdrawProposal={onWithdrawProposal}
			/>,
		);
		await act(async () => {
			await Promise.resolve();
		});

		const withdrawBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw');
		expect(withdrawBtn).toBeDefined();
		await act(async () => {
			withdrawBtn!.click();
			await Promise.resolve();
		});
		expect(onWithdrawProposal).toHaveBeenCalledWith(42);
	});
});
