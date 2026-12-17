import { useEffect, useMemo, useRef, useState } from 'react';
import {
	A2UIProcessor,
	A2UIRenderer,
	BASIC_CATALOG_ID,
	createWordPressCatalog,
	PROTOCOL_VERSION,
	wordPressViews,
	type ActionMessage,
	type View,
} from '@swissspidy/a2ui-wp';
import type { ClarifyingQuestion, DraftAnswer } from '@swissspidy/graft-core';

/**
 * Renders clarifying questions from `draftSpec()` as an interactive A2UI v1.0
 * surface using `@swissspidy/a2ui-wp` (`ChoicePicker` for suggested options,
 * `TextField` for freeform answers, and `Button` actions to re-draft or dismiss).
 */

export const CLARIFY_SURFACE_ID = 'graft_clarify';

/** Omit media views so clarifying screens can never trigger external fetches. */
const MEDIA_VIEWS = new Set(['Image', 'Video', 'AudioPlayer']);
const SAFE_VIEWS: Record<string, View> = Object.fromEntries(
	Object.entries(wordPressViews).filter(([name]) => !MEDIA_VIEWS.has(name)),
);

/** Prefixes question ids so keys like "prototype" or "constructor" never collide with Object.prototype. */
export const answerKey = (id: string): string => `q_${id}`;

/** Builds the A2UI v1.0 messages for a set of clarifying questions. */
export function buildClarifyingQuestionsMessages(questions: ClarifyingQuestion[]): object[] {
	const components: Array<Record<string, unknown>> = [
		{
			id: 'header',
			component: 'Text',
			text: '### Clarifying questions',
		},
		{
			id: 'subtitle',
			component: 'Text',
			text: 'Pick suggested answers or enter your own, then apply them to refine the spec.',
			variant: 'caption',
		},
	];

	const rootChildren: string[] = ['header', 'subtitle'];
	const initialAnswers: Record<string, { selected: string[]; other: string }> = {};

	questions.forEach((q, index) => {
		const groupId = `q_${index}`;
		const key = answerKey(q.id);
		const groupChildren: string[] = [];
		const hasOptions = Array.isArray(q.options) && q.options.length > 0;
		const allowFreeform = q.allowFreeform !== false || !hasOptions;

		initialAnswers[key] = { selected: [], other: '' };

		if (hasOptions) {
			const choiceId = `q_${index}_choice`;
			components.push({
				id: choiceId,
				component: 'ChoicePicker',
				label: q.question,
				variant: q.multiple ? 'multipleSelection' : 'mutuallyExclusive',
				displayStyle: q.options!.length <= 4 ? 'chips' : 'checkbox',
				options: q.options!.map((opt) => ({ label: opt, value: opt })),
				value: { '@path': `/answers/${key}/selected` },
			});
			groupChildren.push(choiceId);
		}

		if (allowFreeform) {
			const otherId = `q_${index}_other`;
			components.push({
				id: otherId,
				component: 'TextField',
				label: hasOptions ? 'Or write your own answer' : q.question,
				placeholder: q.placeholder ?? (hasOptions ? 'Custom answer or extra detail…' : 'Your answer…'),
				variant: 'shortText',
				value: { '@path': `/answers/${key}/other` },
			});
			groupChildren.push(otherId);
		}

		components.push({
			id: groupId,
			component: 'Column',
			children: groupChildren,
		});
		rootChildren.push(groupId);
	});

	components.push(
		{ id: 'apply_label', component: 'Text', text: 'Apply answers & re-draft' },
		{
			id: 'apply_btn',
			component: 'Button',
			variant: 'primary',
			child: 'apply_label',
			action: { event: { name: 'apply_answers' } },
		},
		{ id: 'dismiss_label', component: 'Text', text: 'Dismiss' },
		{
			id: 'dismiss_btn',
			component: 'Button',
			variant: 'borderless',
			child: 'dismiss_label',
			action: { event: { name: 'dismiss_questions' } },
		},
		{
			id: 'actions',
			component: 'Row',
			children: ['apply_btn', 'dismiss_btn'],
		},
		{
			id: 'root',
			component: 'Column',
			children: [...rootChildren, 'actions'],
		},
	);

	return [
		{
			version: PROTOCOL_VERSION,
			createSurface: { surfaceId: CLARIFY_SURFACE_ID, catalogId: BASIC_CATALOG_ID },
		},
		{
			version: PROTOCOL_VERSION,
			updateComponents: { surfaceId: CLARIFY_SURFACE_ID, components },
		},
		{
			version: PROTOCOL_VERSION,
			updateDataModel: { surfaceId: CLARIFY_SURFACE_ID, path: '/answers', value: initialAnswers },
		},
	];
}

/** Extracts answered clarifying questions from the A2UI surface's `/answers` data model. */
export function collectClarifyingAnswers(questions: ClarifyingQuestion[], data: unknown): DraftAnswer[] {
	if (!data || typeof data !== 'object') {
		return [];
	}
	const map = data as Record<string, { selected?: unknown; other?: unknown } | undefined>;
	const answers: DraftAnswer[] = [];

	for (const q of questions) {
		const key = answerKey(q.id);
		const entry = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
		if (!entry) {
			continue;
		}
		const selected = Array.isArray(entry.selected)
			? entry.selected.map((v) => String(v).trim()).filter(Boolean)
			: typeof entry.selected === 'string' && entry.selected.trim()
				? [entry.selected.trim()]
				: [];
		const other = typeof entry.other === 'string' ? entry.other.trim() : '';

		let answer = '';
		if (selected.length > 0 && other) {
			answer = `${selected.join(', ')} (${other})`;
		} else if (selected.length > 0) {
			answer = selected.join(', ');
		} else if (other) {
			answer = other;
		}

		if (answer) {
			answers.push({ question: q.question, answer });
		}
	}

	return answers;
}

export interface ClarifyingQuestionsProps {
	questions: ClarifyingQuestion[];
	disabled?: boolean;
	onSubmit(answers: DraftAnswer[]): void;
	onDismiss(): void;
}

export function ClarifyingQuestions({ questions, disabled = false, onSubmit, onDismiss }: ClarifyingQuestionsProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const [hint, setHint] = useState<string | null>(null);
	const key = JSON.stringify(questions);

	const processor = useMemo(() => {
		const catalog = createWordPressCatalog({ views: SAFE_VIEWS });
		const instance = new A2UIProcessor({ catalogs: [catalog] });
		instance.processMessages(buildClarifyingQuestionsMessages(questions));
		return instance;
		// Recreate the surface only when the questions payload changes.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key]);

	useEffect(() => {
		setHint(null);
	}, [key]);

	useEffect(() => {
		if (containerRef.current) {
			containerRef.current.inert = disabled;
		}
	}, [disabled]);

	const handleAction = ({ action }: ActionMessage) => {
		if (disabled) {
			return;
		}
		if (action.name === 'dismiss_questions') {
			onDismiss();
			return;
		}
		if (action.name === 'apply_answers') {
			const data = processor.getSurface(CLARIFY_SURFACE_ID)?.dataModel.get('/answers');
			const answers = collectClarifyingAnswers(questions, data);
			if (answers.length === 0) {
				setHint('Select a suggested answer or enter your own for at least one question.');
				return;
			}
			setHint(null);
			onSubmit(answers);
		}
	};

	return (
		<div
			ref={containerRef}
			data-graft-draft-questions=""
			style={{
				padding: 14,
				border: '1px solid #c5d9ed',
				borderLeft: '4px solid #2271b1',
				borderRadius: 6,
				background: '#fff',
				opacity: disabled ? 0.65 : 1,
				transition: 'opacity 120ms ease',
			}}
		>
			<A2UIRenderer processor={processor} onAction={handleAction} />
			{hint ? (
				<p data-graft-clarify-hint="" style={{ margin: '8px 0 0', fontSize: 12, color: '#8a1c1c' }} role="alert">
					{hint}
				</p>
			) : null}
		</div>
	);
}
