import type { ClarifyingQuestion, DraftAnswer } from '@swissspidy/graft-core';

/**
 * Neutral, zero-dependency A2UI v1.0 DOM renderer for clarifying questions in
 * the Chrome extension options page. Builds standard A2UI v1.0 messages
 * (`ChoicePicker`, `TextField`, `Text`, `Button`, `Column`, `Row`) and renders
 * them with native HTML controls styled via `options.css` light/dark variables.
 */

export const CLARIFY_SURFACE_ID = 'graft_clarify';
export const BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
export const PROTOCOL_VERSION = 'v1.0';

/** Prefixes question ids so keys like "prototype" or "constructor" never collide with Object.prototype. */
export const answerKey = (id: string): string => `q_${id}`;

/** Escapes a JSON Pointer reference token per RFC 6901 (`~` before `/`). */
export const escapePointerSegment = (segment: string): string => segment.replace(/~/g, '~0').replace(/\//g, '~1');

interface A2UIComponent {
	id: string;
	component: string;
	[prop: string]: unknown;
}

interface A2UIMessage {
	version: string;
	createSurface?: { surfaceId: string; catalogId: string };
	updateComponents?: { surfaceId: string; components: A2UIComponent[] };
	updateDataModel?: { surfaceId: string; path: string; value: unknown };
}

/** Builds the A2UI v1.0 messages for a set of clarifying questions. */
export function buildClarifyingQuestionsMessages(questions: ClarifyingQuestion[]): A2UIMessage[] {
	const components: A2UIComponent[] = [
		{ id: 'header', component: 'Text', text: '### Clarifying questions' },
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
		const pointerKey = escapePointerSegment(key);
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
				value: { '@path': `/answers/${pointerKey}/selected` },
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
				value: { '@path': `/answers/${pointerKey}/other` },
			});
			groupChildren.push(otherId);
		}

		components.push({ id: groupId, component: 'Column', children: groupChildren });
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
		{ id: 'actions', component: 'Row', children: ['apply_btn', 'dismiss_btn'] },
		{ id: 'root', component: 'Column', children: [...rootChildren, 'actions'] },
	);

	return [
		{ version: PROTOCOL_VERSION, createSurface: { surfaceId: CLARIFY_SURFACE_ID, catalogId: BASIC_CATALOG_ID } },
		{ version: PROTOCOL_VERSION, updateComponents: { surfaceId: CLARIFY_SURFACE_ID, components } },
		{ version: PROTOCOL_VERSION, updateDataModel: { surfaceId: CLARIFY_SURFACE_ID, path: '/answers', value: initialAnswers } },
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

const DISALLOWED_COMPONENTS = new Set(['Image', 'Video', 'AudioPlayer']);

function pointerSegments(path: string): string[] {
	return path
		.replace(/^\/+/, '')
		.split('/')
		.filter(Boolean)
		.map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function getAtPath(root: Record<string, unknown>, path: string): unknown {
	let current: unknown = root;
	for (const seg of pointerSegments(path)) {
		if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, seg)) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[seg];
	}
	return current;
}

function setAtPath(root: Record<string, unknown>, path: string, value: unknown): void {
	const segments = pointerSegments(path);
	if (segments.length === 0) {
		return;
	}
	let current: Record<string, unknown> = root;
	for (let i = 0; i < segments.length - 1; i++) {
		const seg = segments[i]!;
		const next = Object.prototype.hasOwnProperty.call(current, seg) ? current[seg] : undefined;
		if (!next || typeof next !== 'object') {
			current[seg] = Object.create(null) as Record<string, unknown>;
		}
		current = current[seg] as Record<string, unknown>;
	}
	current[segments[segments.length - 1]!] = value;
}

function bindingPath(value: unknown): string | undefined {
	if (value && typeof value === 'object' && typeof (value as { '@path'?: unknown })['@path'] === 'string') {
		return (value as { '@path': string })['@path'];
	}
	return undefined;
}

/**
 * Renders a set of A2UI v1.0 messages into `container` using neutral DOM
 * controls and returns the live data model.
 */
export function renderA2UISurface(
	container: HTMLElement,
	messages: A2UIMessage[],
	onEvent: (name: string, dataModel: Record<string, unknown>) => void,
): Record<string, unknown> {
	const components = new Map<string, A2UIComponent>();
	const dataModel: Record<string, unknown> = Object.create(null);

	for (const message of messages) {
		if (message.updateComponents) {
			for (const comp of message.updateComponents.components) {
				if (!DISALLOWED_COMPONENTS.has(comp.component)) {
					components.set(comp.id, comp);
				}
			}
		}
		if (message.updateDataModel) {
			setAtPath(dataModel, message.updateDataModel.path, structuredClone(message.updateDataModel.value));
		}
	}

	const renderNode = (id: string): HTMLElement | null => {
		const comp = components.get(id);
		if (!comp) {
			return null;
		}

		switch (comp.component) {
			case 'Column': {
				const div = document.createElement('div');
				div.className = 'a2ui-column';
				for (const childId of (comp.children as string[] | undefined) ?? []) {
					const child = renderNode(childId);
					if (child) {
						div.append(child);
					}
				}
				return div;
			}
			case 'Row': {
				const div = document.createElement('div');
				div.className = 'a2ui-row';
				for (const childId of (comp.children as string[] | undefined) ?? []) {
					const child = renderNode(childId);
					if (child) {
						div.append(child);
					}
				}
				return div;
			}
			case 'Text': {
				const raw = typeof comp.text === 'string' ? comp.text : '';
				const headingMatch = /^(#{1,6})\s+(.*)$/.exec(raw);
				if (headingMatch) {
					const h = document.createElement('h3');
					h.className = 'a2ui-heading';
					h.textContent = headingMatch[2]!;
					return h;
				}
				const p = document.createElement('p');
				p.className = comp.variant === 'caption' ? 'muted a2ui-caption' : 'a2ui-text';
				p.textContent = raw;
				return p;
			}
			case 'ChoicePicker': {
				const fieldset = document.createElement('fieldset');
				fieldset.className = 'a2ui-choice';
				const label = typeof comp.label === 'string' ? comp.label : '';
				if (label) {
					const legend = document.createElement('legend');
					legend.textContent = label;
					fieldset.append(legend);
				}
				const path = bindingPath(comp.value);
				const multiple = comp.variant === 'multipleSelection';
				const chips = comp.displayStyle === 'chips';
				const options = Array.isArray(comp.options)
					? (comp.options as Array<{ label?: unknown; value?: unknown }>).map((o) => ({
							value: String(o.value ?? ''),
							label: String(o.label ?? o.value ?? ''),
						}))
					: [];

				const getSelected = (): string[] => {
					const current = path ? getAtPath(dataModel, path) : [];
					return Array.isArray(current) ? current.map(String) : typeof current === 'string' && current ? [current] : [];
				};

				const setSelected = (next: string[]) => {
					if (path) {
						setAtPath(dataModel, path, next);
					}
				};

				if (chips) {
					const row = document.createElement('div');
					row.className = 'a2ui-chips';
					const buttons: Array<{ value: string; btn: HTMLButtonElement }> = [];
					const sync = () => {
						const active = getSelected();
						for (const item of buttons) {
							const pressed = active.includes(item.value);
							item.btn.setAttribute('aria-pressed', String(pressed));
							item.btn.className = pressed ? 'a2ui-chip selected' : 'a2ui-chip';
						}
					};
					for (const opt of options) {
						const btn = document.createElement('button');
						btn.type = 'button';
						btn.className = 'a2ui-chip';
						btn.textContent = opt.label;
						btn.setAttribute('aria-pressed', 'false');
						btn.addEventListener('click', () => {
							const active = getSelected();
							if (multiple) {
								setSelected(active.includes(opt.value) ? active.filter((v) => v !== opt.value) : [...active, opt.value]);
							} else {
								setSelected(active.includes(opt.value) ? [] : [opt.value]);
							}
							sync();
						});
						buttons.push({ value: opt.value, btn });
						row.append(btn);
					}
					sync();
					fieldset.append(row);
				} else {
					const list = document.createElement('div');
					list.className = 'a2ui-choice-list';
					const groupName = `a2ui-${comp.id}`;
					for (const opt of options) {
						const itemLabel = document.createElement('label');
						itemLabel.className = 'a2ui-choice-option';
						const input = document.createElement('input');
						input.type = multiple ? 'checkbox' : 'radio';
						input.name = groupName;
						input.value = opt.value;
						input.checked = getSelected().includes(opt.value);
						input.addEventListener('change', () => {
							const active = getSelected();
							if (multiple) {
								setSelected(input.checked ? [...new Set([...active, opt.value])] : active.filter((v) => v !== opt.value));
							} else if (input.checked) {
								setSelected([opt.value]);
							}
						});
						itemLabel.append(input, document.createTextNode(opt.label));
						list.append(itemLabel);
					}
					fieldset.append(list);
				}
				return fieldset;
			}
			case 'TextField': {
				const wrap = document.createElement('div');
				wrap.className = 'a2ui-field';
				const inputId = `a2ui-${comp.id}`;
				const labelText = typeof comp.label === 'string' ? comp.label : '';
				if (labelText) {
					const label = document.createElement('label');
					label.htmlFor = inputId;
					label.textContent = labelText;
					wrap.append(label);
				}
				const path = bindingPath(comp.value);
				const input = document.createElement('input');
				input.id = inputId;
				input.type = 'text';
				if (typeof comp.placeholder === 'string') {
					input.placeholder = comp.placeholder;
				}
				const initial = path ? getAtPath(dataModel, path) : '';
				input.value = typeof initial === 'string' ? initial : '';
				input.addEventListener('input', () => {
					if (path) {
						setAtPath(dataModel, path, input.value);
					}
				});
				wrap.append(input);
				return wrap;
			}
			case 'Button': {
				const btn = document.createElement('button');
				btn.type = 'button';
				btn.className = comp.variant === 'primary' ? '' : comp.variant === 'borderless' ? 'tertiary' : 'secondary';
				const childComp = typeof comp.child === 'string' ? components.get(comp.child) : undefined;
				btn.textContent = typeof childComp?.text === 'string' ? childComp.text : comp.id;
				const eventName = (comp.action as { event?: { name?: string } } | undefined)?.event?.name;
				if (eventName) {
					btn.addEventListener('click', () => onEvent(eventName, dataModel));
				}
				return btn;
			}
			default:
				return null;
		}
	};

	const rootEl = renderNode('root');
	container.replaceChildren(...(rootEl ? [rootEl] : []));
	return dataModel;
}

export interface ClarifyingQuestionsHandle {
	setDisabled(disabled: boolean): void;
	unmount(): void;
}

/**
 * Mounts an interactive A2UI clarifying-questions panel into `container`.
 */
export function mountClarifyingQuestions(
	container: HTMLElement,
	questions: ClarifyingQuestion[],
	handlers: { onSubmit(answers: DraftAnswer[]): void; onDismiss(): void },
): ClarifyingQuestionsHandle {
	const panel = document.createElement('div');
	panel.className = 'a2ui-clarify-panel';
	panel.dataset.graftDraftQuestions = '';

	const surfaceHost = document.createElement('div');
	const hint = document.createElement('p');
	hint.className = 'error a2ui-clarify-hint';
	hint.setAttribute('role', 'alert');
	hint.hidden = true;

	let disabled = false;

	renderA2UISurface(surfaceHost, buildClarifyingQuestionsMessages(questions), (name, dataModel) => {
		if (disabled) {
			return;
		}
		if (name === 'dismiss_questions') {
			handlers.onDismiss();
			return;
		}
		if (name === 'apply_answers') {
			const answers = collectClarifyingAnswers(questions, dataModel.answers);
			if (answers.length === 0) {
				hint.textContent = 'Select a suggested answer or enter your own for at least one question.';
				hint.hidden = false;
				return;
			}
			hint.hidden = true;
			handlers.onSubmit(answers);
		}
	});

	panel.append(surfaceHost, hint);
	container.replaceChildren(panel);

	return {
		setDisabled(next: boolean) {
			disabled = next;
			panel.inert = next;
			panel.classList.toggle('is-disabled', next);
		},
		unmount() {
			container.replaceChildren();
		},
	};
}
