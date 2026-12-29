import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import apiFetch from '@wordpress/api-fetch';
import { Button, CheckboxControl, Notice } from '@wordpress/components';
import { compileSpec, draftSpec, extractSpec, hashSpec, validateSpec, type Build, type ClarifyingQuestion, type CompileEvent, type DraftAnswer, type DraftContext, type ModelClient, type ModelResponse, type Spec, type StateContract, type Surface, type SurfaceGap, type Verification } from '@swissspidy/graft-core';
import { wordpressA2UIFormat } from '../a2ui.ts';
import { hostGuide } from '../guide.ts';
import { ClarifyingQuestions } from './clarifying-questions.tsx';
import { SpecEditor } from './spec-editor.tsx';

/**
 * Writing a customization in wp-admin: describe what you want in plain
 * English (or start from an idea chip) to draft a spec, review its plain-
 * language summary or edit the spec directly with live
 * validation against this site's surface, and compile in the browser. Model
 * requests go through the site (POST /graft/v1/generate → the WordPress AI
 * client), so no provider key reaches the browser.
 */

export const TEMPLATE = `---
graft: 1
id: my-customization
host: wordpress
mount:
  slot: admin.page
  menu: { parent: posts, title: My page }
audience: [editor, administrator]
permissions:
  - posts:read
---

# What it does

Who sees it, what they see, and what they can do.

## Acceptance criteria

- One observable behavior per line {#first-behavior}
`;

const SAFE_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
const SAFE_OPT = /^[a-z0-9_-]{1,64}$/;

/** Builds a valid starter spec template tailored to a contextual screen/slot. */
export function templateForContext(context?: DraftContext): string {
	const slot = context?.slot;
	if (!slot || slot === 'admin.page') {
		const rawParent = (context?.mountOptions?.menu as { parent?: unknown } | undefined)?.parent;
		const parent = typeof rawParent === 'string' && SAFE_OPT.test(rawParent) ? rawParent : 'posts';
		if (parent === 'posts') {
			return TEMPLATE;
		}
		return TEMPLATE.replace('menu: { parent: posts, title: My page }', `menu: { parent: "${parent}", title: My page }`);
	}
	const postType = typeof context?.mountOptions?.post_type === 'string' && SAFE_OPT.test(context.mountOptions.post_type)
		? context.mountOptions.post_type
		: undefined;
	if (slot === 'dashboard.widget') {
		return `---
graft: 1
id: my-dashboard-widget
host: wordpress
mount:
  slot: dashboard.widget
  title: My widget
audience: [editor, administrator]
permissions:
  - posts:read
---

# What it does

What this Dashboard widget shows and what people can do from it.

## Acceptance criteria

- One observable behavior per line {#first-behavior}
`;
	}
	if (slot === 'posts.list.row-actions') {
		const postTypeLine = postType && postType !== 'post' ? `\n  post_type: "${postType}"` : '';
		return `---
graft: 1
id: my-row-action
host: wordpress
mount:
  slot: posts.list.row-actions${postTypeLine}
audience: [editor, administrator]
permissions:
  - posts:read
---

# What it does

When this row action appears on a row and what clicking it does.

## Acceptance criteria

- One observable behavior per line {#first-behavior}
`;
	}
	if (slot === 'post.editor.panel') {
		const postTypeLine = postType && postType !== 'post' ? `\n  post_type: "${postType}"` : '';
		return `---
graft: 1
id: my-editor-panel
host: wordpress
mount:
  slot: post.editor.panel
  title: My checklist${postTypeLine}
audience: [editor, administrator]
permissions:
  - posts:read
---

# What it does

What this block editor sidebar panel checks or lets the writer do.

## Acceptance criteria

- One observable behavior per line {#first-behavior}
`;
	}
	return TEMPLATE;
}

export type AuthoringUrlIntent =
	| { action: 'new'; context?: DraftContext }
	| { action: 'edit'; specId: string }
	| { action: 'fork'; specId: string };

/** Parses contextual deep-link params (?action=new&slot=..., ?action=edit&spec=..., or ?action=fork&spec=...) for Tools → Customizations. */
export function parseAuthoringParams(search: string, surface: Surface | null): AuthoringUrlIntent | null {
	const params = new URLSearchParams(search);
	const action = params.get('action');
	if (action === 'edit' || action === 'fork') {
		const spec = params.get('spec') ?? '';
		return SAFE_SLUG.test(spec) ? { action, specId: spec } : null;
	}
	if (action === 'new') {
		const rawSlot = params.get('slot') ?? '';
		const slot = rawSlot && surface && Object.prototype.hasOwnProperty.call(surface.slots, rawSlot) ? rawSlot : undefined;
		const postType = params.get('post_type') ?? '';
		const parent = params.get('parent') ?? '';
		const mountOptions: Record<string, unknown> = {};
		if (slot && (slot === 'posts.list.row-actions' || slot === 'post.editor.panel') && SAFE_OPT.test(postType)) {
			mountOptions.post_type = postType;
		}
		if (slot === 'admin.page' && SAFE_OPT.test(parent)) {
			mountOptions.menu = { parent };
		}
		const screen = slot ? (surface?.slots[slot]?.title ?? slot) : undefined;
		const context: DraftContext | undefined = slot
			? {
					slot,
					...(screen ? { screen } : {}),
					...(Object.keys(mountOptions).length > 0 ? { mountOptions } : {}),
				}
			: undefined;
		return { action: 'new', ...(context ? { context } : {}) };
	}
	return null;
}

export interface StarterIdea {
	label: string;
	slot: string;
	prompt: string;
}

export const WORDPRESS_IDEAS: StarterIdea[] = [
	{
		label: 'Pending posts widget',
		slot: 'dashboard.widget',
		prompt: 'A dashboard widget showing up to 5 pending posts waiting for review, with a quick approve button for editors.',
	},
	{
		label: 'Stale drafts audit',
		slot: 'admin.page',
		prompt: 'An admin page under Posts listing drafts not updated in 14 days, showing title, author, and days since last update.',
	},
	{
		label: 'Pre-publish checklist',
		slot: 'post.editor.panel',
		prompt: 'A block editor sidebar panel checking the saved headline (20 to 70 characters) and saved excerpt before publishing, noting that writers must save and reload the editor to refresh the check.',
	},
	{
		label: 'Editorial Kanban board',
		slot: 'admin.page',
		prompt: 'An admin page under Posts showing posts grouped in columns by status (draft, pending, published) with drag-and-drop to change status.',
	},
];

function tryParseJson(text: string): Record<string, unknown> | null {
	const trimmed = text.trim();
	if (!trimmed) {
		return null;
	}
	try {
		const parsed = JSON.parse(trimmed);
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
	} catch {
		// PHP warnings or notices emitted before a REST JSON body break strict JSON.parse.
		const start = trimmed.indexOf('{');
		const end = trimmed.lastIndexOf('}');
		if (start !== -1 && end > start) {
			try {
				const parsed = JSON.parse(trimmed.slice(start, end + 1));
				return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
			} catch {
				return null;
			}
		}
		return null;
	}
}

function isResponseLike(value: unknown): value is Response {
	return (
		(typeof Response !== 'undefined' && value instanceof Response) ||
		(typeof value === 'object' && value !== null && typeof (value as Response).text === 'function' && typeof (value as Response).status === 'number')
	);
}

function formatRestErrorPayload(parsed: Record<string, unknown> | null, status: number | undefined, fallback: string): string {
	const code = parsed && typeof parsed.code === 'string' ? parsed.code : '';
	const message = parsed && typeof parsed.message === 'string' ? parsed.message.trim() : '';
	if (message.length > 0) {
		if (code === 'prompt_network_error') {
			if (/\b(?:timed?\s*out|cURL error 28|operation timed out)\b/i.test(message)) {
				return 'The AI provider timed out before responding. Try again, or increase the timeout with the graft_ai_request_timeout filter.';
			}
			return "Could not reach the AI provider. Check the site's network connection and AI connector settings, then try again.";
		}
		return message;
	}
	if (status === 504) {
		return 'The AI request timed out (HTTP 504). Try again.';
	}
	if (status === 503) {
		return 'The AI service is temporarily unavailable (HTTP 503). Try again.';
	}
	if (typeof status === 'number' && status > 0) {
		return `${fallback} (HTTP ${status})`;
	}
	return fallback;
}

function isWpErrorPayload(value: Record<string, unknown>): boolean {
	return typeof value.code === 'string' && typeof value.message === 'string' && !('output' in value);
}

/** Extracts a readable error message from a REST Response or thrown error. */
export async function extractRestError(error: unknown, fallback: string): Promise<string> {
	if (isResponseLike(error)) {
		try {
			const text = await error.text();
			const parsed = tryParseJson(text);
			return formatRestErrorPayload(parsed, error.status, fallback);
		} catch {
			return formatRestErrorPayload(null, error.status, fallback);
		}
	}
	if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
		return formatRestErrorPayload(error as Record<string, unknown>, undefined, fallback);
	}
	return fallback;
}

export const restModel: ModelClient = {
	async generate(request) {
		try {
			const response = await apiFetch<Response | ModelResponse>({
				path: '/graft/v1/generate',
				method: 'POST',
				data: request,
				parse: false,
			});
			if (isResponseLike(response)) {
				const text = await response.text();
				const parsed = tryParseJson(text);
				if (!response.ok) {
					throw new Error(formatRestErrorPayload(parsed, response.status, 'AI request failed'));
				}
				if (!parsed) {
					throw new Error(`The AI endpoint returned an unexpected response (HTTP ${response.status}).`);
				}
				if (isWpErrorPayload(parsed)) {
					throw new Error(formatRestErrorPayload(parsed, response.status, 'AI request failed'));
				}
				return parsed as unknown as ModelResponse;
			}
			if (response && typeof response === 'object' && isWpErrorPayload(response as unknown as Record<string, unknown>)) {
				throw new Error(formatRestErrorPayload(response as unknown as Record<string, unknown>, undefined, 'AI request failed'));
			}
			return response as ModelResponse;
		} catch (error) {
			if (error instanceof Error) {
				throw error;
			}
			throw new Error(await extractRestError(error, 'AI request failed.'));
		}
	},
};

function describe(event: CompileEvent): string {
	switch (event.type) {
		case 'request':
			return event.purpose === 'checks' ? `Writing checks from the criteria (attempt ${event.attempt})…` : `Building (attempt ${event.attempt})…`;
		case 'rejected':
			return `Attempt ${event.attempt} was rejected: ${event.problems.join(' ')}`;
		case 'verified':
			return event.passed ? 'The checks pass.' : 'Some checks fail; trying again.';
	}
}

function Stepper({ step }: { step: 1 | 2 | 3 }) {
	const items = [
		{ num: 1, label: 'Describe' },
		{ num: 2, label: 'Review' },
		{ num: 3, label: 'Build & verify' },
	] as const;
	return (
		<ol
			data-graft-steps=""
			aria-label="Customization steps"
			style={{
				display: 'flex',
				alignItems: 'center',
				gap: 16,
				margin: 0,
				padding: 0,
				listStyle: 'none',
				fontSize: 13,
				flexWrap: 'wrap',
			}}
		>
			{items.map((item) => {
				const done = item.num < step;
				const active = item.num === step;
				return (
					<li
						key={item.num}
						aria-current={active ? 'step' : undefined}
						style={{
							display: 'flex',
							alignItems: 'center',
							gap: 6,
							color: active ? '#1d2327' : done ? '#005c12' : '#646970',
							fontWeight: active ? 600 : 400,
						}}
					>
						<span
							style={{
								display: 'inline-flex',
								alignItems: 'center',
								justifyContent: 'center',
								width: 20,
								height: 20,
								borderRadius: '50%',
								fontSize: 11,
								fontWeight: 600,
								background: active ? '#2271b1' : done ? '#edfaef' : '#f0f0f1',
								color: active ? '#fff' : done ? '#005c12' : '#646970',
								border: done ? '1px solid #b8e6bf' : 'none',
							}}
						>
							{done ? '✓' : item.num}
						</span>
						{item.label}
					</li>
				);
			})}
		</ol>
	);
}

export interface SpecScope {
	type: 'org' | 'team' | 'user';
	role?: string;
}

function SpecSummaryCard({
	spec,
	surface,
	scopes,
	personal,
	scope,
	editingOtherOwner,
	sourceVisible,
	onToggleSource,
}: {
	spec: Spec;
	surface: Surface;
	scopes: Record<string, string>;
	personal: boolean;
	scope?: SpecScope | null;
	editingOtherOwner?: string;
	sourceVisible: boolean;
	onToggleSource(): void;
}) {
	const slotTitle = surface.slots[spec.manifest.mount.slot]?.title ?? spec.manifest.mount.slot;
	const manifestAudience = spec.manifest.audience ?? [];
	const audienceLabel = editingOtherOwner
		? `Only ${editingOtherOwner}`
		: personal
			? 'Only you'
			: scope?.type === 'team' && scope.role
				? manifestAudience.length > 0 && !manifestAudience.includes(scope.role)
					? `${scope.role} (team) and ${manifestAudience.join(', ')}`
					: `${scope.role} (team)`
				: manifestAudience.length > 0
					? manifestAudience.join(', ')
					: 'All logged-in users';

	return (
		<div
			data-graft-spec-summary=""
			style={{
				padding: 14,
				border: '1px solid #dcdcde',
				borderRadius: 6,
				background: '#fff',
				display: 'flex',
				flexDirection: 'column',
				gap: 10,
			}}
		>
			<div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
				<div>
					<div style={{ fontWeight: 600, fontSize: 15, color: '#1d2327' }}>{spec.title}</div>
					<div className="description" style={{ margin: '2px 0 0', fontSize: 12 }}>
						In <strong>{slotTitle}</strong> · Visible to <strong>{audienceLabel}</strong> · <code>{spec.manifest.id}</code>
					</div>
				</div>
				<Button variant="tertiary" size="compact" data-graft-toggle-source="" onClick={onToggleSource}>
					{sourceVisible ? 'Hide spec source' : 'Edit spec source'}
				</Button>
			</div>
			{spec.manifest.permissions.length > 0 ? (
				<div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
					<span style={{ fontSize: 12, color: '#646970', fontWeight: 500 }}>Permissions:</span>
					{spec.manifest.permissions.map((scope) => (
						<span
							key={scope}
							style={{
								fontSize: 12,
								padding: '2px 8px',
								borderRadius: 999,
								background: '#f0f6fc',
								color: '#0a4b78',
								border: '1px solid #c5d9ed',
							}}
						>
							{scopes[scope] ?? surface.scopes[scope]?.title ?? scope}
						</span>
					))}
				</div>
			) : null}
			{spec.criteria.length > 0 ? (
				<div>
					<div style={{ fontSize: 12, color: '#646970', fontWeight: 600, marginBottom: 4 }}>What Graft will verify:</div>
					<ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: '#1d2327', display: 'flex', flexDirection: 'column', gap: 2 }}>
						{spec.criteria.map((c) => (
							<li key={c.id}>{c.text}</li>
						))}
					</ul>
				</div>
			) : null}
		</div>
	);
}

export interface AuthoringProps {
	surface: Surface;
	/** Plain-language scope titles (falls back to surface.scopes). */
	scopes?: Record<string, string>;
	onSaved(message: string): void;
	onCancel(): void;
	/** Optional toast/snackbar callback for errors and status updates. */
	onNotify?: (message: string, status?: 'error' | 'success' | 'info') => void;
	/** Called when a model request succeeds after an initial unavailable snapshot. */
	onAiReady?: () => void;
	/** Whether the site had an AI text-generation connector configured at page load. Defaults to true when omitted. */
	aiAvailable?: boolean;
	/** URL to Settings → Connectors (for administrators). */
	connectorsUrl?: string | null;
	/**
	 * Starts a sandbox and returns a function that runs a build's checks in
	 * it. Without it, or when it fails to start, builds are saved unverified.
	 */
	startVerifier?: () => Promise<(build: Build, spec: Spec) => Promise<Verification>>;
	/**
	 * The author is not an administrator: the customization is theirs
	 * alone, and is only saved once its checks passed (ADR 0014).
	 */
	personalOnly?: boolean;
	/** The permissions a customization of one's own may have without an administrator's approval. */
	selfService?: string[];
	/** The author's roles on the site: a customization of their own is shown to them as one of its audience. */
	roles?: string[];
	/** Optional starting spec source (e.g. from importing a spec-only file or editing an existing customization). */
	initialSource?: string;
	/** Optional starting "Only for me" selection (preserved from import/edit handoff). */
	initialPersonal?: boolean;
	/** Optional full stored scope (preserves org/team/user scope on edits and accepted proposals). */
	initialScope?: SpecScope | null;
	/** Existing customization id being edited, so re-drafting keeps the same id and scope cannot be changed. */
	editingSpecId?: string;
	/** Owner display name when an administrator is editing another user's personal customization. */
	editingOtherOwner?: string;
	/** Whether this spec was imported from outside (preserves import provenance in the change log). */
	imported?: boolean;
	/** Optional screen/slot context where the author clicked "Customize" (ADR 0022). */
	initialContext?: DraftContext;
	/** Optional model client override (defaults to restModel). */
	model?: ModelClient;
}

export function Authoring({
	surface,
	scopes = {},
	onSaved,
	onCancel,
	onNotify,
	onAiReady,
	aiAvailable = true,
	connectorsUrl = null,
	startVerifier,
	personalOnly = false,
	selfService = [],
	roles = [],
	initialSource,
	initialPersonal = false,
	initialScope = null,
	editingSpecId,
	editingOtherOwner,
	imported = false,
	initialContext,
	model = restModel,
}: AuthoringProps) {
	const [activeContext, setActiveContext] = useState<DraftContext | undefined>(initialContext);
	const [inputMode, setInputMode] = useState<'describe' | 'extract'>('describe');
	const [request, setRequest] = useState('');
	const [legacyCode, setLegacyCode] = useState('');
	const [extractNotes, setExtractNotes] = useState('');
	const [extractGaps, setExtractGaps] = useState<SurfaceGap[]>([]);
	const [extractContracts, setExtractContracts] = useState<StateContract[]>([]);
	const [drafting, setDrafting] = useState(false);
	const [questions, setQuestions] = useState<ClarifyingQuestion[]>([]);
	const [hasSpec, setHasSpec] = useState(Boolean(initialSource));
	const [sourceVisible, setSourceVisible] = useState(Boolean(initialSource));
	const [source, setSource] = useState(() => initialSource ?? templateForContext(initialContext));
	const [log, setLog] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [debounced, setDebounced] = useState(source);
	const [aiReady, setAiReady] = useState(aiAvailable);
	const requestRef = useRef<HTMLTextAreaElement>(null);
	// For the person writing it only: a way to live with a customization before the whole audience gets it.
	const [chosePersonal, setPersonal] = useState(initialPersonal || initialScope?.type === 'user');
	const personal = personalOnly || (editingSpecId && initialScope ? initialScope.type === 'user' : chosePersonal);

	useEffect(() => {
		setAiReady(aiAvailable);
	}, [aiAvailable]);

	const markAiReady = () => {
		if (!aiReady) {
			setAiReady(true);
			onAiReady?.();
		}
	};

	const reportError = (message: string) => {
		setError(message);
		onNotify?.(message, 'error');
	};

	useEffect(() => {
		const timer = setTimeout(() => setDebounced(source), 300);
		return () => clearTimeout(timer);
	}, [source]);
	const validation = useMemo(() => validateSpec(debounced, { surface }), [debounced, surface]);
	const current = debounced === source;
	// A customization for oneself is shown to its author as one of the roles its spec names: its checks ran as those.
	// Skip this check when an administrator edits another user's personal customization (their own roles do not apply).
	const audience = validation.spec?.manifest.audience ?? [];
	const notForMe = personal && !editingOtherOwner && audience.length > 0 && !audience.some((role) => roles.includes(role));
	const idMismatch = Boolean(editingSpecId && validation.spec && validation.spec.manifest.id !== editingSpecId);
	const ideas = useMemo(() => {
		const available = WORDPRESS_IDEAS.filter((idea) => idea.slot in surface.slots);
		const targetSlot = activeContext?.slot;
		if (!targetSlot) {
			return available;
		}
		return [...available.filter((idea) => idea.slot === targetSlot), ...available.filter((idea) => idea.slot !== targetSlot)];
	}, [surface.slots, activeContext?.slot]);

	const draft = async (answers?: DraftAnswer[]) => {
		const isRefinement = Boolean(answers && answers.length > 0);
		const trimmed = request.trim();
		if (!trimmed && !isRefinement) {
			return;
		}
		const previousSource = source;
		setDrafting(true);
		setError(null);
		if (!isRefinement) {
			setQuestions([]);
			setExtractGaps([]);
			setExtractContracts([]);
		}
		try {
			const keepPrevious = Boolean(editingSpecId) || (isRefinement && hasSpec);
			const drafted = await draftSpec({
				request: trimmed || 'Refine the customization spec based on the clarifying answers.',
				surface,
				model,
				...(personal ? (editingOtherOwner ? { scope: 'user' as const } : { scope: 'user' as const, roles }) : {}),
				...(activeContext ? { context: activeContext } : {}),
				...(keepPrevious ? { previousSpec: previousSource } : {}),
				...(isRefinement ? { answers } : {}),
			});
			markAiReady();
			if (!drafted.ok) {
				if (!isRefinement) {
					if (drafted.spec) {
						setSource(drafted.spec);
						setDebounced(drafted.spec);
						setHasSpec(true);
						setSourceVisible(true);
					}
					setQuestions(drafted.clarifyingQuestions ?? []);
				}
				reportError(drafted.errors.join(' ') || 'Could not draft a valid spec from that description. Try adding more specific details.');
				return;
			}
			const unchanged = isRefinement && drafted.spec.trim() === previousSource.trim();
			setSource(drafted.spec);
			setDebounced(drafted.spec);
			setHasSpec(true);
			setSourceVisible(unchanged);
			setQuestions(drafted.clarifyingQuestions ?? []);
			if (unchanged) {
				const notice = 'The model returned the same spec unchanged. Review the spec source or edit your description if your answers were not applied.';
				setError(notice);
				onNotify?.(notice, 'info');
			} else if (isRefinement) {
				onNotify?.('Updated the spec with your answers.', 'success');
			}
		} catch (e) {
			reportError(await extractRestError(e, 'Drafting failed.'));
		} finally {
			setDrafting(false);
		}
	};

	const extract = async () => {
		const trimmed = legacyCode.trim();
		if (!trimmed) {
			return;
		}
		setDrafting(true);
		setError(null);
		setQuestions([]);
		try {
			const extracted = await extractSpec({
				code: trimmed,
				surface,
				model,
				...(extractNotes.trim() ? { notes: extractNotes.trim() } : {}),
			});
			markAiReady();
			if (!extracted.ok) {
				if (extracted.spec) {
					setSource(extracted.spec);
					setDebounced(extracted.spec);
					setHasSpec(true);
					setSourceVisible(true);
					setExtractGaps(extracted.gaps ?? []);
					setExtractContracts(extracted.stateContracts ?? []);
				} else if (!hasSpec) {
					setExtractGaps(extracted.gaps ?? []);
					setExtractContracts(extracted.stateContracts ?? []);
				}
				reportError(extracted.errors.join(' ') || 'Could not extract a valid spec from that PHP snippet.');
				return;
			}
			setExtractGaps(extracted.gaps ?? []);
			setExtractContracts(extracted.stateContracts ?? []);
			setSource(extracted.spec);
			setDebounced(extracted.spec);
			setHasSpec(true);
			setSourceVisible(false);
			onNotify?.('Extracted a spec from the PHP snippet. Review any omitted behaviors and state contracts below before building.', 'success');
		} catch (e) {
			reportError(await extractRestError(e, 'Spec extraction failed.'));
		} finally {
			setDrafting(false);
		}
	};

	const build = async () => {
		if (busy || drafting) {
			return;
		}
		const parsed = validateSpec(source, { surface });
		if (!parsed.spec) {
			return;
		}
		if (editingSpecId && parsed.spec.manifest.id !== editingSpecId) {
			reportError(`This edit must keep customization id "${editingSpecId}" (got "${parsed.spec.manifest.id}"). Restore the original id before building.`);
			return;
		}
		setBusy(true);
		setError(null);
		setLog([]);
		try {
			const specHash = await hashSpec(source);
			const spec = parsed.spec;
			let verify: ((build: Build, spec: Spec) => Promise<Verification>) | undefined;
			let sandboxFailed: string | null = null;
			if (personalOnly && !startVerifier) {
				reportError('This site does not check customizations in the browser, so you cannot build your own here. Ask an administrator.');
				return;
			}
			if (startVerifier) {
				setLog(['Starting a private WordPress in this browser to run the checks…']);
				try {
					verify = await startVerifier();
				} catch (e) {
					sandboxFailed = (e as { message?: string }).message ?? 'it did not start';
					if (personalOnly) {
						// Before any model call: nothing unverified of one's own can be saved.
						reportError(`The private WordPress that runs the checks could not start in this browser (${sandboxFailed}), and your customization can only be saved once its checks pass.`);
						return;
					}
					setLog((lines) => [...lines, `The private WordPress could not start (${sandboxFailed}); the build will be saved unverified.`]);
				}
			}
			const result = await compileSpec({
				spec: parsed.spec,
				specHash,
				surface,
				format: wordpressA2UIFormat,
				model: restModel,
				host: hostGuide,
				...(verify ? { verify: (candidate: Build) => verify(candidate, spec) } : {}),
				onEvent: (event) => setLog((lines) => [...lines, describe(event)]),
			});
			markAiReady();
			if (result.unverifiable?.length) {
				reportError(
					`Some criteria cannot be checked, so nothing could guarantee them: ${result.unverifiable
						.map((u) => `"${u.criterion}": ${u.reason}`)
						.join(' ')} Make them observable (what someone sees or can do), or move them out of the acceptance criteria.`,
				);
				setSourceVisible(true);
				return;
			}
			if (!result.ok || !result.build) {
				reportError('The build did not succeed. Make the criteria more specific or simplify the spec, then try again.');
				return;
			}
			const saveScope = editingSpecId && initialScope ? initialScope : personal ? { type: 'user' as const } : initialScope ?? undefined;
			const version = await apiFetch<{ version: number }>({
				path: '/graft/v1/specs',
				method: 'POST',
				data: {
					source,
					manifest: parsed.spec.manifest,
					title: parsed.spec.title,
					...(saveScope ? { scope: saveScope } : {}),
					...(imported ? { imported: true } : {}),
				},
			});
			const stored = await apiFetch<{ state: string }>({
				path: `/graft/v1/specs/${parsed.spec.manifest.id}/versions/${version.version}/builds`,
				method: 'POST',
				data: { build: result.build, verification: result.verification ?? null },
			});
			const verified = result.verification?.passed === true;
			const title = `"${parsed.spec.title}"`;
			onSaved(
				stored.state === 'active'
					? `${title} was built and verified, and is live for you: it only reads, so it needed no approval.`
					: verified
						? personalOnly
							? `${title} was built and verified. It changes things, so an administrator has to approve it before you see it.`
							: `${title} was built and verified. Review and approve it below.`
						: `${title} was built. It needs verification before it can be approved${sandboxFailed ? ` (the in-browser check could not run: ${sandboxFailed})` : ''}.`,
			);
		} catch (e) {
			reportError(await extractRestError(e, 'Building failed.'));
		} finally {
			setBusy(false);
		}
	};

	const errors = validation.diagnostics.filter((d) => d.severity === 'error');
	const warnings = validation.diagnostics.filter((d) => d.severity === 'warning');
	const working = busy || drafting;
	const activeStep: 1 | 2 | 3 = busy ? 3 : hasSpec ? 2 : 1;

	const personalSection = (
		<>
			{personalOnly ? (
				<p data-graft-personal-only="" style={{ margin: 0 }}>
					This customization is yours alone: only you will see it. If all it asks for is{' '}
					{selfService.length > 0
						? selfService.map((scope, i) => (
								<Fragment key={scope}>
									{i ? ', ' : ''}
									<code>{scope}</code>
								</Fragment>
							))
						: 'nothing'}
					, it goes live as soon as its checks pass. Anything more waits for an administrator.
				</p>
			) : editingSpecId ? (
				editingOtherOwner ? (
					<p data-graft-editing-scope="user" className="description" style={{ margin: 0 }}>
						Editing a personal customization for <strong>{editingOtherOwner}</strong>. Its scope stays personal.
					</p>
				) : initialScope?.type === 'team' ? (
					<p data-graft-editing-scope="team" className="description" style={{ margin: 0 }}>
						Team customization{initialScope.role ? ` (${initialScope.role})` : ''}. Its scope cannot be changed on an existing id.
					</p>
				) : personal ? (
					<p data-graft-editing-scope="user" className="description" style={{ margin: 0 }}>
						Personal customization (only for you). To share it with everyone, promote it after saving.
					</p>
				) : null
			) : null}
			<div data-graft-personal-option="" hidden={personalOnly || Boolean(editingSpecId)}>
				<CheckboxControl
					__nextHasNoMarginBottom
					label="Only for me"
					help="Shown to you alone, as one of the roles its audience names. It still needs approval. A customization for everyone is a new one, with its own id."
					checked={chosePersonal}
					onChange={(checked) => (working ? undefined : setPersonal(checked))}
				/>
			</div>
		</>
	);

	return (
		<div className="graft-authoring" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
			<Stepper step={activeStep} />
			{!aiReady ? (
				<Notice status="warning" isDismissible={false}>
					<span data-graft-ai-unavailable="">
						No AI connector is configured on this site.{' '}
						{connectorsUrl ? (
							<>
								Configure one under{' '}
								<a href={connectorsUrl} target="_blank" rel="noopener noreferrer">
									Settings → Connectors
								</a>{' '}
								to draft and build customizations, then try again here without losing your edits.
							</>
						) : (
							'Ask an administrator to configure one under Settings → Connectors.'
						)}
					</span>
				</Notice>
			) : null}
			{activeContext?.slot && Object.prototype.hasOwnProperty.call(surface.slots, activeContext.slot) ? (
				<div
					data-graft-context-banner={activeContext.slot}
					style={{
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'space-between',
						gap: 8,
						padding: '8px 12px',
						background: '#f0f6fc',
						border: '1px solid #c5d9ed',
						borderRadius: 6,
						fontSize: 13,
						color: '#0a4b78',
					}}
				>
					<span>
						Targeting <strong>{surface.slots[activeContext.slot]?.title ?? activeContext.slot}</strong>
						{typeof activeContext.mountOptions?.post_type === 'string' ? ` (${activeContext.mountOptions.post_type})` : ''}
					</span>
					<Button
						variant="tertiary"
						size="compact"
						disabled={working}
						onClick={() => {
							setActiveContext(undefined);
							if (!hasSpec) {
								setSource(TEMPLATE);
								setDebounced(TEMPLATE);
							}
						}}
					>
						Any location
					</Button>
				</div>
			) : null}
			<div
				data-graft-describe-box=""
				style={{
					display: 'flex',
					flexDirection: 'column',
					gap: 10,
					padding: 14,
					background: '#f6f7f7',
					border: '1px solid #dcdcde',
					borderRadius: 6,
				}}
			>
				{!editingSpecId ? (
					<div data-graft-input-mode="" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
						<Button
							variant={inputMode === 'describe' ? 'primary' : 'secondary'}
							size="compact"
							disabled={working}
							onClick={() => setInputMode('describe')}
						>
							Describe in plain English
						</Button>
						<Button
							variant={inputMode === 'extract' ? 'primary' : 'secondary'}
							size="compact"
							disabled={working}
							data-graft-extract-tab=""
							onClick={() => setInputMode('extract')}
						>
							Import from PHP snippet
						</Button>
					</div>
				) : null}
				{inputMode === 'describe' ? (
					<>
						<div>
							<label htmlFor="graft-spec-request" style={{ fontWeight: 600, color: '#1d2327' }}>
								Describe what you want
							</label>
							<p id="graft-spec-request-hint" className="description" style={{ margin: '2px 0 0' }}>
								Plain English; Graft drafts a spec with objective acceptance criteria you can review before building.
							</p>
						</div>
						{ideas.length > 0 && !hasSpec ? (
							<div data-graft-ideas="" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
								<span style={{ fontSize: 12, color: '#646970' }}>Try an idea:</span>
								{ideas.map((idea) => (
									<button
										key={idea.label}
										type="button"
										disabled={working}
										onClick={() => {
											setRequest(idea.prompt);
											requestRef.current?.focus();
										}}
										style={{
											fontSize: 12,
											padding: '3px 10px',
											borderRadius: 999,
											border: '1px solid #c3c4c7',
											background: '#fff',
											color: '#1d2327',
											cursor: working ? 'default' : 'pointer',
											opacity: working ? 0.6 : 1,
										}}
									>
										{idea.label}
									</button>
								))}
							</div>
						) : null}
						<textarea
							ref={requestRef}
							id="graft-spec-request"
							value={request}
							onChange={(event) => {
								setRequest(event.target.value);
								if (questions.length > 0) {
									setQuestions([]);
								}
							}}
							onKeyDown={(event) => {
								if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !working && request.trim().length > 0) {
									event.preventDefault();
									void draft();
								}
							}}
							rows={3}
							placeholder="e.g. A dashboard widget listing pending posts older than 3 days with a quick approve button for editors."
							aria-describedby="graft-spec-request-hint"
							style={{
								width: '100%',
								padding: '10px 12px',
								border: '1px solid #c3c4c7',
								borderRadius: 4,
								fontSize: 13,
								lineHeight: 1.5,
								resize: 'vertical',
								boxSizing: 'border-box',
							}}
							disabled={working}
						/>
						<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
							<div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
								<Button
									variant={hasSpec ? 'secondary' : 'primary'}
									isBusy={drafting}
									disabled={working || request.trim().length === 0}
									onClick={() => void draft()}
								>
									{hasSpec ? 'Re-draft spec' : 'Draft spec'}
								</Button>
								{!hasSpec ? (
									<Button
										variant="secondary"
										disabled={working}
										data-graft-open-spec=""
										onClick={() => {
											setHasSpec(true);
											setSourceVisible(true);
										}}
									>
										Write spec manually
									</Button>
								) : null}
								{!hasSpec ? (
									<Button variant="tertiary" disabled={working} onClick={onCancel}>
										Cancel
									</Button>
								) : null}
							</div>
							<span className="description" style={{ fontSize: 12, margin: 0 }}>
								Ctrl/⌘ + Enter to draft
							</span>
						</div>
						{questions.length > 0 ? (
							<ClarifyingQuestions
								questions={questions}
								disabled={working}
								onSubmit={(answers) => void draft(answers)}
								onDismiss={() => setQuestions([])}
							/>
						) : null}
					</>
				) : (
					<>
						<div>
							<label htmlFor="graft-legacy-code" style={{ fontWeight: 600, color: '#1d2327' }}>
								Paste legacy PHP snippet or plugin code
							</label>
							<p id="graft-legacy-code-hint" className="description" style={{ margin: '2px 0 0' }}>
								Graft extracts a validated spec for this site&apos;s surface, preserves persistent data contracts, and lists any behaviors outside the surface.
							</p>
						</div>
						<textarea
							id="graft-legacy-code"
							data-graft-legacy-code=""
							value={legacyCode}
							onChange={(event) => setLegacyCode(event.target.value)}
							onKeyDown={(event) => {
								if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !working && legacyCode.trim().length > 0) {
									event.preventDefault();
									void extract();
								}
							}}
							rows={6}
							placeholder="<?php&#10;// Paste a functions.php snippet or small utility plugin here…"
							aria-describedby="graft-legacy-code-hint"
							style={{
								width: '100%',
								padding: '10px 12px',
								border: '1px solid #c3c4c7',
								borderRadius: 4,
								fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
								fontSize: 12,
								lineHeight: 1.5,
								resize: 'vertical',
								boxSizing: 'border-box',
							}}
							disabled={working}
						/>
						<input
							type="text"
							value={extractNotes}
							onChange={(event) => setExtractNotes(event.target.value)}
							placeholder="Optional notes (e.g. target slot, audience, or behaviors to ignore)"
							disabled={working}
							style={{
								width: '100%',
								padding: '6px 10px',
								border: '1px solid #c3c4c7',
								borderRadius: 4,
								fontSize: 13,
								boxSizing: 'border-box',
							}}
						/>
						<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
							<div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
								<Button
									variant="primary"
									isBusy={drafting}
									disabled={working || legacyCode.trim().length === 0}
									data-graft-extract-submit=""
									onClick={() => void extract()}
								>
									Extract spec
								</Button>
								{!hasSpec ? (
									<Button variant="tertiary" disabled={working} onClick={onCancel}>
										Cancel
									</Button>
								) : null}
							</div>
							<span className="description" style={{ fontSize: 12, margin: 0 }}>
								Ctrl/⌘ + Enter to extract
							</span>
						</div>
					</>
				)}
				{extractContracts.length > 0 || extractGaps.length > 0 ? (
					<div
						data-graft-extract-report=""
						style={{
							padding: '10px 12px',
							background: '#fff',
							border: '1px solid #c3c4c7',
							borderRadius: 4,
							fontSize: 13,
						}}
					>
						{extractContracts.length > 0 ? (
							<div style={{ marginBottom: extractGaps.length > 0 ? 10 : 0 }}>
								<strong>State contracts to preserve</strong>
								<ul style={{ margin: '4px 0 0 18px', listStyle: 'disc' }}>
									{extractContracts.map((contract, i) => (
										<li key={`${contract.kind}-${contract.name}-${i}`}>
											<code>{contract.name}</code> ({contract.kind}): {contract.format}
										</li>
									))}
								</ul>
							</div>
						) : null}
						{extractGaps.length > 0 ? (
							<div>
								<strong>Behaviors outside this site&apos;s surface (omitted)</strong>
								<ul style={{ margin: '4px 0 0 18px', listStyle: 'disc' }}>
									{extractGaps.map((gap, i) => (
										<li key={`${gap.behavior}-${i}`}>
											<strong>{gap.behavior}</strong> — {gap.reason}
										</li>
									))}
								</ul>
							</div>
						) : null}
					</div>
				) : null}
			</div>
			{error ? (
				<Notice status="error" onRemove={() => setError(null)}>
					{error}
				</Notice>
			) : null}
			{!hasSpec ? personalSection : null}
			{hasSpec ? (
				<>
					{validation.spec ? (
						<SpecSummaryCard
							spec={validation.spec}
							surface={surface}
							scopes={scopes}
							personal={personal}
							scope={editingSpecId ? initialScope : null}
							{...(editingOtherOwner ? { editingOtherOwner } : {})}
							sourceVisible={sourceVisible}
							onToggleSource={() => setSourceVisible((v) => !v)}
						/>
					) : null}
					{sourceVisible || !validation.spec ? (
						<>
							<SpecEditor
								id="graft-spec-source"
								value={source}
								onChange={(next) => {
									setSource(next);
									if (questions.length > 0) {
										setQuestions([]);
									}
								}}
								disabled={working}
								diagnostics={validation.diagnostics}
								validating={!current}
								valid={validation.ok}
								describedBy="graft-spec-diagnostics"
							/>
							<ul
								id="graft-spec-diagnostics"
								className="graft-diagnostics"
								aria-live="polite"
								style={{
									margin: 0,
									padding: '10px 14px',
									listStyle: 'none',
									borderRadius: 6,
									border: `1px solid ${errors.length > 0 ? '#f0b8b8' : warnings.length > 0 ? '#f0d78c' : '#dcdcde'}`,
									background: errors.length > 0 ? '#fcf0f1' : warnings.length > 0 ? '#fcf9e8' : '#f6f7f7',
									display: 'flex',
									flexDirection: 'column',
									gap: 4,
									fontSize: 13,
								}}
							>
								{current && validation.ok && errors.length === 0 ? (
									<li style={{ color: '#005c12', fontWeight: 500 }}>Valid for this site.</li>
								) : null}
								{!current ? <li style={{ color: '#646970' }}>Checking spec…</li> : null}
								{[...errors, ...warnings].map((d, i) => (
									<li
										key={i}
										className={d.severity === 'error' ? 'graft-error' : 'graft-warning'}
										style={{ color: d.severity === 'error' ? '#8a1c1c' : '#614200' }}
									>
										{d.line ? `Line ${d.line}: ` : ''}
										{d.message}
									</li>
								))}
							</ul>
						</>
					) : null}
					{log.length > 0 ? (
						<ol
							className="graft-build-log"
							style={{
								margin: 0,
								padding: '10px 14px 10px 28px',
								background: '#f6f7f7',
								border: '1px solid #dcdcde',
								borderRadius: 6,
								fontSize: 13,
								display: 'flex',
								flexDirection: 'column',
								gap: 4,
							}}
						>
							{log.map((line, i) => (
								<li key={i}>{line}</li>
							))}
						</ol>
					) : null}
					{idMismatch && validation.spec ? (
						<Notice status="warning" isDismissible={false}>
							<span data-graft-id-mismatch="">
								This edit must keep customization id <code>{editingSpecId}</code> (currently <code>{validation.spec.manifest.id}</code>). Restore the original id before building.
							</span>
						</Notice>
					) : null}
					{notForMe ? (
						<Notice status="warning" isDismissible={false}>
							<span data-graft-not-for-me="">
								This customization is for you alone, but its audience ({audience.join(', ')}) does not include your role ({roles.join(', ') || 'none'}), so you would not see it. Add your
								role to <code>audience</code>, and say in the criteria what you should see.
							</span>
						</Notice>
					) : null}
					{personalSection}
					<div style={{ display: 'flex', gap: 8 }}>
						<Button variant="primary" isBusy={busy} disabled={working || !validation.ok || !current || notForMe || idMismatch} onClick={() => void build()}>
							Build it
						</Button>
						<Button variant="tertiary" disabled={working} onClick={onCancel}>
							Cancel
						</Button>
					</div>
				</>
			) : null}
		</div>
	);
}
