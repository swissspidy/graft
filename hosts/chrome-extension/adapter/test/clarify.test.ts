// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClarifyingQuestion } from '@swissspidy/graft-core';
import { mountClarifyingQuestions } from '../src/extension/clarify.ts';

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

describe('Chrome extension clarifying questions form', () => {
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
		const hint = container.querySelector<HTMLElement>('.clarify-hint');
		expect(hint?.hidden).toBe(false);
		expect(hint?.textContent).toContain('Select a suggested answer');
	});

	it('handles special question ids and checkbox lists (>4 options) cleanly', () => {
		const specialQuestions: ClarifyingQuestion[] = [
			{
				id: 'sort/order',
				question: 'Sort order?',
				options: ['Newest', 'Oldest'],
				multiple: false,
				allowFreeform: true,
			},
			{
				id: 'filter~scope/mode~1',
				question: 'Filter mode?',
				options: ['A', 'B', 'C', 'D', 'E'],
				multiple: true,
				allowFreeform: true,
				placeholder: 'Enter filter…',
			},
		];

		container = document.createElement('div');
		document.body.append(container);
		const onSubmit = vi.fn();
		mountClarifyingQuestions(container, specialQuestions, { onSubmit, onDismiss: vi.fn() });

		const newestBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Newest')!;
		newestBtn.click();

		const checkboxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
		expect(checkboxes).toHaveLength(5);
		checkboxes[0]!.checked = true;
		checkboxes[0]!.dispatchEvent(new Event('change', { bubbles: true }));

		const filterInput = container.querySelector<HTMLInputElement>('input[placeholder="Enter filter…"]')!;
		filterInput.value = 'only open';
		filterInput.dispatchEvent(new Event('input', { bubbles: true }));

		const applyBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Apply answers & re-draft')!;
		applyBtn.click();

		expect(onSubmit).toHaveBeenCalledWith([
			{ question: 'Sort order?', answer: 'Newest' },
			{ question: 'Filter mode?', answer: 'A, only open' },
		]);
	});
});
