import { isValidUax31Identifier } from '@a2ui/web_core/v1_0';
import { PROTOCOL } from './catalog.ts';
import type { A2UIBuild, A2UIComponent } from './types.ts';

/** The protocol of surfaces built before A2UI v1.0. */
export const PROTOCOL_V0_9 = 'a2ui/v0.9';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Component types that take checks (`@checks` in v1.0). */
const CHECKABLE = new Set(['Button', 'TextField', 'CheckBox']);

/**
 * A v0.9 value in v1.0: bindings `{"path"}` become `{"@path"}`, calls
 * `{"call"}` become `{"@call"}`, and a literal key starting with "@" is
 * escaped by doubling it, as v1.0 reads such keys as directives.
 */
function upValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(upValue);
	}
	if (!isObject(value)) {
		return value;
	}
	const keys = Object.keys(value);
	if (typeof value.path === 'string' && keys.length === 1) {
		return { '@path': value.path };
	}
	if (typeof value.call === 'string' && keys.every((key) => ['call', 'args', 'returnType'].includes(key))) {
		return { '@call': value.call, ...(value.args !== undefined ? { args: upValue(value.args) } : {}), ...(value.returnType !== undefined ? { returnType: value.returnType } : {}) };
	}
	return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key.startsWith('@') ? `@${key}` : key, upValue(inner)]));
}

/** An id v1.0 accepts (a UAX #31 identifier) for one it does not, unique among `taken`. */
function identifier(id: string, taken: Set<string>): string {
	let base = id.replace(/[^\p{ID_Continue}]+/gu, '_').replace(/^_+|_+$/g, '');
	if (!isValidUax31Identifier(base)) {
		base = `c_${base}`;
	}
	let candidate = base;
	for (let n = 2; taken.has(candidate); n++) {
		candidate = `${base}_${n}`;
	}
	taken.add(candidate);
	return candidate;
}

/** A v0.9 Text's `h1`…`h5` variant as a Markdown heading in its text, or undefined when the text cannot carry one. */
function headingText(text: unknown, level: number): unknown {
	const hashes = '#'.repeat(level);
	if (typeof text === 'string') {
		return `${hashes} ${text}`;
	}
	if (isObject(text) && typeof text.path === 'string' && Object.keys(text).length === 1) {
		return { '@call': 'formatString', args: { value: `${hashes} \${${text.path}}` } };
	}
	if (isObject(text) && text.call === 'formatString' && isObject(text.args) && typeof text.args.value === 'string') {
		return upValue({ ...text, args: { ...text.args, value: `${hashes} ${text.args.value}` } });
	}
	return undefined;
}

/**
 * Brings an A2UI v0.9 surface up to A2UI v1.0, keeping what checks see:
 *
 * - bindings and calls are written `{"@path"}` and `{"@call"}`;
 * - `checks` and `accessibility` become `@checks` and `@accessibility`;
 * - a Text's `h1`…`h5` variant becomes a Markdown heading in its text;
 * - a component id that is not an identifier ("go-live") is renamed
 *   ("go_live") wherever it is referenced, and a Button keeps the old one
 *   as its `actionId`, which is the id checks name it by;
 * - a TextField's `validationRegexp` becomes a `regex` check.
 *
 * Returns the build as it was when it is already v1.0. `problems` lists
 * what could not be carried over; a build with problems is not returned.
 * The caller recomputes the build's refs: the props a catalog uses change.
 */
export function upgradeA2UI(build: A2UIBuild): { build?: A2UIBuild; problems: string[] } {
	if (build.ui?.protocol === PROTOCOL) {
		return { build, problems: [] };
	}
	if (build.ui?.protocol !== PROTOCOL_V0_9) {
		return { problems: [`Only A2UI v0.9 surfaces can be upgraded, not "${String(build.ui?.protocol)}".`] };
	}
	const problems: string[] = [];
	const taken = new Set(build.ui.components.map((component) => component.id).filter((id) => isValidUax31Identifier(id)));
	const renamed = new Map<string, string>();
	for (const { id } of build.ui.components) {
		if (!isValidUax31Identifier(id) && !renamed.has(id)) {
			renamed.set(id, identifier(id, taken));
		}
	}
	const ref = (id: unknown) => (typeof id === 'string' ? (renamed.get(id) ?? id) : id);

	const components = build.ui.components.map((component): A2UIComponent => {
		const { id, component: type, ...props } = component;
		const out: A2UIComponent = { id: ref(id) as string, component: type };
		// In place, so the component's properties keep their order.
		const check = (rules: unknown[]) => {
			out['@checks'] = [...((out['@checks'] as unknown[] | undefined) ?? []), ...rules];
		};
		for (const [key, value] of Object.entries(props)) {
			if (key === 'checks' && Array.isArray(value)) {
				check(upValue(value) as unknown[]);
			} else if (key === 'accessibility') {
				out['@accessibility'] = upValue(value);
			} else if (key === 'child') {
				out.child = ref(value);
			} else if (key === 'children') {
				out.children = Array.isArray(value) ? value.map(ref) : isObject(value) ? { ...value, componentId: ref(value.componentId) } : value;
			} else if (key === 'validationRegexp' && type === 'TextField' && typeof value === 'string') {
				check([{ condition: { '@call': 'regex', args: { value: upValue(props.value), pattern: value } }, message: 'Value does not match required pattern.' }]);
			} else if (key === 'variant' && type === 'Text' && typeof value === 'string' && /^h[1-6]$/.test(value)) {
				const text = headingText(props.text, Number(value.slice(1)));
				if (text === undefined) {
					problems.push(`The Text "${id}" is a "${value}" heading whose text cannot carry a Markdown heading; give it a literal, a binding or a formatString.`);
				} else {
					out.text = text;
				}
			} else if (!(key === 'text' && type === 'Text' && out.text !== undefined)) {
				out[key] = upValue(value);
			}
		}
		if (out['@checks'] !== undefined && !CHECKABLE.has(type)) {
			problems.push(`The ${type} "${id}" has checks, which A2UI v1.0 takes only on ${[...CHECKABLE].join(', ')}.`);
		}
		if (renamed.has(id)) {
			if (type === 'Button' && out.actionId === undefined) {
				out.actionId = id;
			} else if (type === 'TextField' || type === 'CheckBox') {
				problems.push(`The input "${id}" must be renamed for A2UI v1.0, and checks name inputs by their id; compile it again.`);
			}
		}
		return out;
	});
	if (problems.length > 0) {
		return { problems };
	}

	const ui = Object.fromEntries(
		Object.entries(build.ui).map(([key, value]) => [key, key === 'protocol' ? PROTOCOL : key === 'components' ? components : key === 'catalogId' ? value : upValue(value)]),
	) as A2UIBuild['ui'];
	return { build: { ...build, ui }, problems };
}
