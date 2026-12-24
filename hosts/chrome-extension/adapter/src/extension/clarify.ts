import type { ClarifyingQuestion, DraftAnswer } from '@swissspidy/graft-core';

/**
 * Direct DOM form for clarifying questions in the extension options page:
 * suggested choices (chips for up to 4 options, radios/checkboxes for more)
 * plus optional freeform text inputs, Apply, and Dismiss controls.
 */

export interface ClarifyingQuestionsCallbacks {
	onSubmit(answers: DraftAnswer[]): void;
	onDismiss(): void;
}

export interface ClarifyingQuestionsHandle {
	setDisabled(disabled: boolean): void;
	unmount(): void;
}

interface QuestionState {
	selected: string[];
	other: string;
}

export function mountClarifyingQuestions(
	container: HTMLElement,
	questions: ClarifyingQuestion[],
	callbacks: ClarifyingQuestionsCallbacks,
): ClarifyingQuestionsHandle {
	const panel = document.createElement('div');
	panel.className = 'clarify-panel';
	panel.setAttribute('role', 'region');
	panel.setAttribute('aria-label', 'Clarifying questions');

	const heading = document.createElement('h3');
	heading.className = 'clarify-heading';
	heading.textContent = 'Clarifying questions';

	const subtitle = document.createElement('p');
	subtitle.className = 'muted clarify-caption';
	subtitle.textContent = 'Pick suggested answers or enter your own, then apply them to refine the spec.';

	const states = new Map<number, QuestionState>();
	const body = document.createElement('div');
	body.className = 'clarify-column';
	body.append(heading, subtitle);

	questions.forEach((q, index) => {
		const state: QuestionState = { selected: [], other: '' };
		states.set(index, state);

		const group = document.createElement('div');
		group.className = 'clarify-column';
		const options = Array.isArray(q.options) ? q.options : [];
		const hasOptions = options.length > 0;
		const allowFreeform = q.allowFreeform !== false || !hasOptions;

		if (hasOptions) {
			const fieldset = document.createElement('fieldset');
			fieldset.className = 'clarify-choice';
			const legend = document.createElement('legend');
			legend.textContent = q.question;
			fieldset.append(legend);

			if (options.length <= 4) {
				const chips = document.createElement('div');
				chips.className = 'clarify-chips';
				const buttons: Array<{ btn: HTMLButtonElement; value: string }> = [];
				const syncChips = () => {
					for (const { btn, value } of buttons) {
						const active = state.selected.includes(value);
						btn.classList.toggle('selected', active);
						btn.setAttribute('aria-pressed', String(active));
					}
				};
				for (const option of options) {
					const btn = document.createElement('button');
					btn.type = 'button';
					btn.className = 'clarify-chip';
					btn.textContent = option;
					btn.setAttribute('aria-pressed', 'false');
					btn.addEventListener('click', () => {
						if (q.multiple) {
							state.selected = state.selected.includes(option) ? state.selected.filter((v) => v !== option) : [...state.selected, option];
						} else {
							state.selected = state.selected.includes(option) ? [] : [option];
						}
						syncChips();
					});
					buttons.push({ btn, value: option });
					chips.append(btn);
				}
				fieldset.append(chips);
			} else {
				const list = document.createElement('div');
				list.className = 'clarify-choice-list';
				for (const option of options) {
					const label = document.createElement('label');
					label.className = 'clarify-choice-option';
					const input = document.createElement('input');
					input.type = q.multiple ? 'checkbox' : 'radio';
					input.name = `graft-clarify-${index}`;
					input.value = option;
					input.addEventListener('change', () => {
						if (q.multiple) {
							state.selected = input.checked
								? state.selected.includes(option)
									? state.selected
									: [...state.selected, option]
								: state.selected.filter((v) => v !== option);
						} else if (input.checked) {
							state.selected = [option];
						}
					});
					label.append(input, document.createTextNode(option));
					list.append(label);
				}
				fieldset.append(list);
			}
			group.append(fieldset);
		}

		if (allowFreeform) {
			const field = document.createElement('div');
			field.className = 'clarify-field';
			const inputId = `graft-clarify-other-${index}`;
			const label = document.createElement('label');
			label.htmlFor = inputId;
			label.textContent = hasOptions ? 'Or write your own answer' : q.question;
			const input = document.createElement('input');
			input.type = 'text';
			input.id = inputId;
			input.placeholder = q.placeholder ?? (hasOptions ? 'Custom answer or extra detail…' : 'Your answer…');
			input.addEventListener('input', () => {
				state.other = input.value;
			});
			field.append(label, input);
			group.append(field);
		}

		body.append(group);
	});

	const hint = document.createElement('p');
	hint.className = 'error clarify-hint';
	hint.setAttribute('role', 'alert');
	hint.hidden = true;

	let isDisabled = false;
	const actions = document.createElement('div');
	actions.className = 'clarify-row';

	const applyBtn = document.createElement('button');
	applyBtn.type = 'button';
	applyBtn.textContent = 'Apply answers & re-draft';
	applyBtn.addEventListener('click', () => {
		if (isDisabled) {
			return;
		}
		const answers: DraftAnswer[] = [];
		questions.forEach((q, index) => {
			const state = states.get(index);
			if (!state) {
				return;
			}
			const parts = [...state.selected];
			const other = state.other.trim();
			if (other) {
				parts.push(other);
			}
			if (parts.length > 0) {
				answers.push({ question: q.question, answer: parts.join(', ') });
			}
		});
		if (answers.length === 0) {
			hint.textContent = 'Select a suggested answer or enter a custom answer for at least one question first.';
			hint.hidden = false;
			return;
		}
		hint.hidden = true;
		callbacks.onSubmit(answers);
	});

	const dismissBtn = document.createElement('button');
	dismissBtn.type = 'button';
	dismissBtn.className = 'tertiary';
	dismissBtn.textContent = 'Dismiss';
	dismissBtn.addEventListener('click', () => {
		if (!isDisabled) {
			callbacks.onDismiss();
		}
	});

	actions.append(applyBtn, dismissBtn);
	body.append(actions);
	panel.append(body, hint);
	container.replaceChildren(panel);

	return {
		setDisabled(disabled: boolean) {
			isDisabled = disabled;
			panel.classList.toggle('is-disabled', disabled);
			for (const control of panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')) {
				control.disabled = disabled;
			}
		},
		unmount() {
			container.replaceChildren();
		},
	};
}
