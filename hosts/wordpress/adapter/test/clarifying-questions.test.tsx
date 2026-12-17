// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClarifyingQuestion } from '@swissspidy/graft-core';
import {
	buildClarifyingQuestionsMessages,
	ClarifyingQuestions,
	collectClarifyingAnswers,
} from '../src/client/clarifying-questions.tsx';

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

const sampleQuestions: ClarifyingQuestion[] = [
	{
		id: 'limit',
		question: 'How many posts should appear?',
		options: ['5', '10', '25'],
		multiple: false,
		allowFreeform: true,
		placeholder: 'Or enter a custom number',
	},
	{
		id: 'columns',
		question: 'Which columns should be shown?',
		options: ['Title', 'Author', 'Date'],
		multiple: true,
		allowFreeform: false,
	},
	{
		id: 'empty-text',
		question: 'What message should show when empty?',
		allowFreeform: true,
		placeholder: 'e.g. All caught up!',
	},
];

describe('buildClarifyingQuestionsMessages', () => {
	it('builds A2UI v1.0 messages with ChoicePicker, TextField, and action buttons', () => {
		const messages = buildClarifyingQuestionsMessages(sampleQuestions) as Array<Record<string, unknown>>;
		expect(messages).toHaveLength(3);
		const updateComponents = messages[1]!.updateComponents as { components: Array<Record<string, unknown>> };
		const types = updateComponents.components.map((c) => c.component);
		expect(types).toContain('ChoicePicker');
		expect(types).toContain('TextField');
		expect(types).toContain('Button');
		expect(types).not.toContain('Image');
		expect(types).not.toContain('Video');

		const limitChoice = updateComponents.components.find((c) => c.id === 'q_0_choice');
		expect(limitChoice?.variant).toBe('mutuallyExclusive');
		expect(limitChoice?.displayStyle).toBe('chips');
		expect(limitChoice?.value).toEqual({ '@path': '/answers/q_limit/selected' });

		const columnsChoice = updateComponents.components.find((c) => c.id === 'q_1_choice');
		expect(columnsChoice?.variant).toBe('multipleSelection');
		expect(updateComponents.components.find((c) => c.id === 'q_1_other')).toBeUndefined();
	});

	it('prefixes prototype and constructor question IDs safely', () => {
		const edgeQuestions: ClarifyingQuestion[] = [
			{ id: 'prototype', question: 'Prototype question?', options: ['Yes', 'No'] },
			{ id: 'constructor', question: 'Constructor question?' },
		];
		const messages = buildClarifyingQuestionsMessages(edgeQuestions) as Array<Record<string, unknown>>;
		const dataModel = messages[2]!.updateDataModel as { value: Record<string, unknown> };
		expect(Object.keys(dataModel.value)).toEqual(['q_prototype', 'q_constructor']);
		expect(
			collectClarifyingAnswers(edgeQuestions, {
				q_prototype: { selected: ['Yes'], other: '' },
				q_constructor: { selected: [], other: 'Custom' },
			}),
		).toEqual([
			{ question: 'Prototype question?', answer: 'Yes' },
			{ question: 'Constructor question?', answer: 'Custom' },
		]);
	});
});

describe('collectClarifyingAnswers', () => {
	it('combines selected options and freeform text and skips unanswered questions', () => {
		const answers = collectClarifyingAnswers(sampleQuestions, {
			q_limit: { selected: ['10'], other: 'only drafts' },
			q_columns: { selected: ['Title', 'Author'], other: '' },
			'q_empty-text': { selected: [], other: '   ' },
		});
		expect(answers).toEqual([
			{ question: 'How many posts should appear?', answer: '10 (only drafts)' },
			{ question: 'Which columns should be shown?', answer: 'Title, Author' },
		]);
	});
});

describe('ClarifyingQuestions (A2UI)', () => {
	it('renders interactive controls via a2ui-wp and submits selected and freeform answers', async () => {
		const onSubmit = vi.fn();
		const onDismiss = vi.fn();
		const el = render(<ClarifyingQuestions questions={sampleQuestions} onSubmit={onSubmit} onDismiss={onDismiss} />);

		// Click "10" in the single-select ToggleGroupControl.
		const tenBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === '10');
		expect(tenBtn).toBeDefined();
		act(() => {
			tenBtn!.click();
		});

		// Click "Title" then "Author" in the multi-select chips.
		const titleBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Title');
		const authorBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Author');
		expect(titleBtn).toBeDefined();
		expect(authorBtn).toBeDefined();
		act(() => {
			titleBtn!.click();
		});
		act(() => {
			authorBtn!.click();
		});

		// Type a freeform answer for the open-ended question.
		const inputs = [...el.querySelectorAll<HTMLInputElement>('input[type="text"]')];
		const emptyInput = inputs.find((input) => input.placeholder === 'e.g. All caught up!');
		expect(emptyInput).toBeDefined();
		const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
		act(() => {
			nativeSetter.call(emptyInput, 'Nothing waiting');
			emptyInput!.dispatchEvent(new Event('input', { bubbles: true }));
		});

		// Click "Apply answers & re-draft".
		const applyBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Apply answers & re-draft');
		expect(applyBtn).toBeDefined();
		await act(async () => {
			applyBtn!.click();
		});

		expect(onSubmit).toHaveBeenCalledWith([
			{ question: 'How many posts should appear?', answer: '10' },
			{ question: 'Which columns should be shown?', answer: 'Title, Author' },
			{ question: 'What message should show when empty?', answer: 'Nothing waiting' },
		]);
	});

	it('shows a hint instead of submitting when no question is answered, and supports Dismiss', async () => {
		const onSubmit = vi.fn();
		const onDismiss = vi.fn();
		const el = render(<ClarifyingQuestions questions={sampleQuestions} onSubmit={onSubmit} onDismiss={onDismiss} />);

		const applyBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Apply answers & re-draft');
		await act(async () => {
			applyBtn!.click();
		});
		expect(onSubmit).not.toHaveBeenCalled();
		expect(el.querySelector('[data-graft-clarify-hint]')?.textContent).toContain('Select a suggested answer');

		const dismissBtn = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Dismiss');
		await act(async () => {
			dismissBtn!.click();
		});
		expect(onDismiss).toHaveBeenCalledTimes(1);
	});
});
