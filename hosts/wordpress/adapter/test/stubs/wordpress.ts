// Test stand-ins for WordPress globals the client bundle maps to window.wp.*.
import { createElement, type ReactNode } from 'react';

export default function apiFetch(): Promise<never> {
	return Promise.reject(new Error('apiFetch is not available in tests'));
}
const stub = () => null;
/** Draws its children in a plain element, so tests can find and use them. */
const element =
	(tag: string) =>
	({ children, onClick, disabled, ...props }: { children?: ReactNode; onClick?: () => void; disabled?: boolean; [prop: string]: unknown }) =>
		createElement(tag, { onClick, disabled, ...Object.fromEntries(Object.entries(props).filter(([key]) => key.startsWith('data-') || key.startsWith('aria-'))) }, children);

export const Button = element('button');
export const Notice = ({ children, status }: { children?: ReactNode; status?: string }) =>
	createElement('div', { className: 'components-notice', 'data-status': status }, children);
export const SnackbarList = ({ notices }: { notices: Array<{ id: string; content: string }> }) =>
	createElement(
		'div',
		{ className: 'components-snackbar-list' },
		notices.map((n) => createElement('div', { key: n.id, className: 'components-snackbar' }, n.content)),
	);
export const BaseControl = ({ label, children, id }: { label?: string; children?: ReactNode; id?: string }) =>
	createElement('div', { className: 'components-base-control', 'data-control-id': id }, label ? createElement('label', { htmlFor: id }, label) : null, children);
export const TextControl = ({
	label,
	value,
	placeholder,
	onChange,
	id,
}: {
	label?: string;
	value: string;
	placeholder?: string;
	onChange(value: string): void;
	id?: string;
}) =>
	createElement(
		'label',
		null,
		label,
		createElement('input', {
			id,
			type: 'text',
			value,
			placeholder,
			onChange: (e: { target: { value: string } }) => onChange(e.target.value),
		}),
	);
export const TextareaControl = ({
	label,
	value,
	placeholder,
	onChange,
}: {
	label?: string;
	value: string;
	placeholder?: string;
	onChange(value: string): void;
}) =>
	createElement(
		'label',
		null,
		label,
		createElement('textarea', {
			value,
			placeholder,
			onChange: (e: { target: { value: string } }) => onChange(e.target.value),
		}),
	);
export const CheckboxControl = ({ label, checked, onChange }: { label?: string; checked: boolean; onChange(checked: boolean): void }) =>
	createElement(
		'label',
		null,
		createElement('input', { type: 'checkbox', checked, onChange: (e: { target: { checked: boolean } }) => onChange(e.target.checked) }),
		label,
	);
export const SelectControl = ({
	label,
	value,
	options,
	disabled,
	onChange,
	...props
}: {
	label?: string;
	value: string;
	options: Array<{ label: string; value: string }>;
	disabled?: boolean;
	onChange(value: string): void;
	[prop: string]: unknown;
}) =>
	createElement(
		'label',
		null,
		label,
		createElement(
			'select',
			{
				value,
				disabled,
				onChange: (e: { target: { value: string } }) => onChange(e.target.value),
				...Object.fromEntries(Object.entries(props).filter(([key]) => key.startsWith('data-') || key.startsWith('aria-'))),
			},
			options.map((opt) => createElement('option', { key: opt.value, value: opt.value }, opt.label)),
		),
	);
export const RadioControl = ({
	label,
	selected,
	options,
	onChange,
}: {
	label?: string;
	selected?: string;
	options: Array<{ label: string; value: string }>;
	onChange(value: string): void;
}) =>
	createElement(
		'fieldset',
		null,
		label ? createElement('legend', null, label) : null,
		options.map((opt) =>
			createElement(
				'label',
				{ key: opt.value },
				createElement('input', { type: 'radio', checked: selected === opt.value, value: opt.value, onChange: () => onChange(opt.value) }),
				opt.label,
			),
		),
	);
export const __experimentalToggleGroupControl = ({
	children,
	value,
	onChange,
}: {
	children?: ReactNode;
	value?: string;
	onChange?: (value: string) => void;
}) =>
	createElement(
		'div',
		{
			role: 'radiogroup',
			'data-value': value ?? '',
			onClick: (e: { target: HTMLElement }) => {
				const btn = e.target.closest<HTMLButtonElement>('button[data-toggle-value]');
				if (btn?.dataset.toggleValue !== undefined) {
					onChange?.(btn.dataset.toggleValue);
				}
			},
		},
		children,
	);
export const __experimentalToggleGroupControlOption = ({ value, label }: { value: string; label: string }) =>
	createElement('button', { type: 'button', 'data-toggle-value': value }, label);
export const SearchControl = stub;
export const DatePicker = stub;
export const DateTimePicker = stub;
export const Dropdown = stub;
export const Modal = stub;
export const RangeControl = stub;
export const TimePicker = stub;
export const Card = element('div');
export const CardHeader = element('div');
export const CardBody = element('div');
export const Spinner = stub;
export const __experimentalVStack = element('div');
export const __experimentalHStack = element('div');
export const __experimentalHeading = element('h3');
export const __experimentalText = element('span');
export const __experimentalDivider = element('hr');
