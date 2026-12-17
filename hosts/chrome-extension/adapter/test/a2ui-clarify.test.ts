// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClarifyingQuestion } from '@swissspidy/graft-core';
import {
	buildClarifyingQuestionsMessages,
	collectClarifyingAnswers,
	mountClarifyingQuestions,
} from '../src/extension/a2ui-clarify.ts';

let container: HTMLDivElement | null = null;

afterEach(() => {
	container?.remove();
	container = null;
});

const questions: ClarifyingQuestion[] = [
	{
		id: 'grouping',
		question: 'How should tabs be grouped?',
		options: ['By domain', 'By window', 'Flat list'],
		multiple: false,
		allowFreeform: true,
		placeholder: 'Custom grouping…',
	},
	{
		id: 'actions',
		question: 'Which actions should each tab have?',
		options: ['Switch', 'Close', 'Pin'],
		multiple: true,
		allowFreeform: false,
	},
	{
		id: 'prototype',
		question: 'Empty state text?',
		allowFreeform: true,
		placeholder: 'e.g. No open tabs',
	},
];

describe('Chrome extension neutral A2UI clarifying questions', () => {
	it('builds A2UI v1.0 messages with prefixed keys and no media components', () => {
		const messages = buildClarifyingQuestionsMessages(questions);
		expect(messages).toHaveLength(3);
		const components = messages[1]!.updateComponents!.components;
		expect(components.map((c) => c.component)).toContain('ChoicePicker');
		expect(components.map((c) => c.component)).toContain('TextField');
		expect(components.map((c) => c.component)).not.toContain('Image');

		const dataModel = messages[2]!.updateDataModel!.value as Record<string, unknown>;
		expect(Object.keys(dataModel)).toEqual(['q_grouping', 'q_actions', 'q_prototype']);
		expect(
			collectClarifyingAnswers(questions, {
				q_grouping: { selected: ['By domain'], other: '' },
				q_prototype: { selected: [], other: 'Nothing here' },
			}),
		).toEqual([
			{ question: 'How should tabs be grouped?', answer: 'By domain' },
			{ question: 'Empty state text?', answer: 'Nothing here' },
		]);
	});

	it('renders interactive chips and text inputs and submits collected answers', () => {
		container = document.createElement('div');
		document.body.append(container);
		const onSubmit = vi.fn();
		const onDismiss = vi.fn();

		const handle = mountClarifyingQuestions(container, questions, { onSubmit, onDismiss });

		const byDomain = [...container.querySelectorAll('button')].find((b) => b.textContent === 'By domain')!;
		const switchBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Switch')!;
		const closeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Close')!;
		byDomain.click();
		switchBtn.click();
		closeBtn.click();

		const emptyInput = container.querySelector<HTMLInputElement>('input[placeholder="e.g. No open tabs"]')!;
		emptyInput.value = 'All clear';
		emptyInput.dispatchEvent(new Event('input', { bubbles: true }));

		const applyBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Apply answers & re-draft')!;
		applyBtn.click();

		expect(onSubmit).toHaveBeenCalledWith([
			{ question: 'How should tabs be grouped?', answer: 'By domain' },
			{ question: 'Which actions should each tab have?', answer: 'Switch, Close' },
			{ question: 'Empty state text?', answer: 'All clear' },
		]);

		// Disabled state blocks further submissions.
		onSubmit.mockClear();
		handle.setDisabled(true);
		applyBtn.click();
		expect(onSubmit).not.toHaveBeenCalled();

		handle.setDisabled(false);
		const dismissBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Dismiss')!;
		dismissBtn.click();
		expect(onDismiss).toHaveBeenCalledTimes(1);
	});

	it('shows an alert hint when applying without answering any question', () => {
		container = document.createElement('div');
		document.body.append(container);
		const onSubmit = vi.fn();
		mountClarifyingQuestions(container, questions, { onSubmit, onDismiss: vi.fn() });

		const applyBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Apply answers & re-draft')!;
		applyBtn.click();

		expect(onSubmit).not.toHaveBeenCalled();
		const hint = container.querySelector<HTMLElement>('.a2ui-clarify-hint');
		expect(hint?.hidden).toBe(false);
		expect(hint?.textContent).toContain('Select a suggested answer');
	});
});
