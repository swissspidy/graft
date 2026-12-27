// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diffSpecLines, forkSpecSource, ProposalsPanel, SharedSpecsPanel, type ProposalRecord } from '../src/client/proposals.tsx';
import { describeChange } from '../src/client/history.tsx';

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
	it('rewrites bare, quoted, and commented frontmatter ids with a unique -fork suffix and returns null when invalid', () => {
		const first = forkSpecSource(baseSpec);
		expect(first).toContain('id: review-queue-fork');
		expect(first).not.toContain('id: review-queue\n');

		const second = forkSpecSource(baseSpec, ['review-queue-fork']);
		expect(second).toContain('id: review-queue-fork-2');

		const doubleQuoted = forkSpecSource(baseSpec.replace('id: review-queue', 'id: "review-queue"'));
		expect(doubleQuoted).toContain('id: review-queue-fork');

		const singleQuoted = forkSpecSource(baseSpec.replace('id: review-queue', "id: 'review-queue'"));
		expect(singleQuoted).toContain('id: review-queue-fork');

		const commented = forkSpecSource(baseSpec.replace('id: review-queue', 'id: review-queue # shared'));
		expect(commented).toContain('id: review-queue-fork # shared');

		const withBom = forkSpecSource(`\uFEFF${baseSpec}`);
		expect(withBom).not.toBeNull();
		expect(withBom?.startsWith('---\n')).toBe(true);
		expect(withBom).toContain('id: review-queue-fork');

		expect(forkSpecSource('no frontmatter here')).toBeNull();
		expect(forkSpecSource('---\ngraft: 1\n---\n# Missing id\n')).toBeNull();
	});
});

describe('describeChange', () => {
	it('omits version when version is 0 (new site-wide proposal) and includes it when positive', () => {
		const submittedNew = describeChange(
			{ time: '2026-12-26T12:00:00Z', user: 2, user_name: 'Edna', what: 'proposal_submitted', spec: 'new-tool', version: 0 },
			{},
		);
		expect(submittedNew).toBe('Edna proposed a change to new-tool.');

		const submittedEdit = describeChange(
			{ time: '2026-12-26T12:00:00Z', user: 2, user_name: 'Edna', what: 'proposal_submitted', spec: 'review-queue', version: 1 },
			{},
		);
		expect(submittedEdit).toBe('Edna proposed a change to review-queue, version 1.');
	});
});

describe('ProposalsPanel', () => {
	it('renders open proposals with new permission highlights, diff, and removes actions after refresh on accept', async () => {
		const fetchProposals = vi
			.fn()
			.mockResolvedValueOnce([sampleProposal])
			.mockResolvedValueOnce([{ ...sampleProposal, status: 'accepted' }]);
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
			await Promise.resolve();
		});
		expect(onAcceptProposal).toHaveBeenCalledWith(42);
		expect(onAccepted).toHaveBeenCalledTimes(1);
		expect(fetchProposals).toHaveBeenCalledTimes(2);
		expect(Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Accept as draft')).toBeUndefined();
	});

	it('lets non-admin authors withdraw their own open proposals and removes action buttons after refresh', async () => {
		const fetchProposals = vi
			.fn()
			.mockResolvedValueOnce([sampleProposal])
			.mockResolvedValueOnce([{ ...sampleProposal, status: 'withdrawn' }]);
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
			await Promise.resolve();
		});
		expect(onWithdrawProposal).toHaveBeenCalledWith(42);
		expect(fetchProposals).toHaveBeenCalledTimes(2);
		expect(Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Withdraw')).toBeUndefined();
	});

	it('renders an error notice when the initial proposals load fails', async () => {
		const fetchProposals = vi.fn().mockRejectedValueOnce(new Error('Network down'));
		const el = render(<ProposalsPanel admin={true} scopes={{}} fetchProposals={fetchProposals} />);
		await act(async () => {
			await Promise.resolve();
		});
		expect(el.querySelector('[data-graft-proposals]')).not.toBeNull();
		expect(el.textContent).toContain('Network down');
	});
});

describe('SharedSpecsPanel', () => {
	it('lists readable shared customizations and fetches spec source for Fork and Propose edit', async () => {
		const fetchReadableSpecs = vi.fn().mockResolvedValue([
			{ spec_id: 'review-queue', version: 1, title: 'Review queue', scope: { type: 'org' }, managed_by: null },
		]);
		const fetchSpecSource = vi.fn().mockResolvedValue({
			spec_id: 'review-queue',
			version: 1,
			title: 'Review queue',
			scope: { type: 'org' },
			managed_by: null,
			source: baseSpec,
		});
		const onFork = vi.fn();
		const onProposeEdit = vi.fn();

		const el = render(
			<SharedSpecsPanel
				fetchReadableSpecs={fetchReadableSpecs}
				fetchSpecSource={fetchSpecSource}
				onFork={onFork}
				onProposeEdit={onProposeEdit}
			/>,
		);
		await act(async () => {
			await Promise.resolve();
		});
		expect(el.querySelector('[data-graft-shared-spec="review-queue"]')).not.toBeNull();

		const forkBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Fork');
		const proposeBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Propose edit');
		expect(forkBtn).toBeDefined();
		expect(proposeBtn).toBeDefined();

		await act(async () => {
			forkBtn!.click();
			await Promise.resolve();
		});
		expect(fetchSpecSource).toHaveBeenCalledWith('review-queue');
		expect(onFork).toHaveBeenCalledWith(expect.objectContaining({ spec_id: 'review-queue', source: baseSpec }));

		await act(async () => {
			proposeBtn!.click();
			await Promise.resolve();
		});
		expect(onProposeEdit).toHaveBeenCalledWith(expect.objectContaining({ spec_id: 'review-queue', source: baseSpec }));
	});
});
