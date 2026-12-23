/**
 * The Graft catalog's functions as plain JavaScript, which the catalog
 * wraps with argument schemas for the verifier and for renderers on
 * web_core.
 * `can` and `set` need the live surface and are bound by whoever draws it.
 */
import { analyzeRegex, MAX_REGEX_VALUE_CODE_POINTS, type CodePointRange, type RegexNode } from '@a2ui/web_core/v1_0';

const MAX_SAFE_REPEAT_BOUND = 256;
const MAX_UNANCHORED_FOLLOWED_REPEAT = 32;
const MAX_STRING_OUTPUT = 65_536;

/** Reads a relative JSON Pointer ("author/name") from a value (own properties only). */
export function readPointer(value: unknown, pointer: string): unknown {
	if (pointer === '' || pointer === '/') {
		return value;
	}
	return pointer
		.replace(/^\//, '')
		.split('/')
		.map((key) => key.replace(/~1/g, '/').replace(/~0/g, '~'))
		.reduce<unknown>(
			(inner, key) => (inner && typeof inner === 'object' && Object.hasOwn(inner, key) ? (inner as Record<string, unknown>)[key] : undefined),
			value,
		);
}

/**
 * The top-level key of the data model an absolute JSON Pointer is under
 * ("/form/title" → "form"): its first segment that is not empty, as the
 * data model reads "//slot" as "/slot". Empty for the root itself ("/"),
 * which holds everything.
 */
export const modelKey = (pointer: string): string => (pointer.split('/').find((segment) => segment !== '') ?? '').replace(/~1/g, '/').replace(/~0/g, '~');

/** Whether a pointer is, or is under, what the host loads: the model's root, the slot, or a data source. */
export const writesLoaded = (pointer: string, loaded: ReadonlySet<string>): boolean => modelKey(pointer) === '' || loaded.has(modelKey(pointer));

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));
const number = (value: unknown): number => (typeof value === 'number' ? value : Number(value));
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const DAY = 86_400_000;

function codePointCount(input: string): number {
	let count = 0;
	for (let i = 0; i < input.length; i++) {
		const cu = input.charCodeAt(i);
		if (cu >= 0xd800 && cu <= 0xdbff && i + 1 < input.length) {
			const low = input.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				i++;
			}
		}
		count++;
	}
	return count;
}

function unwrap(node: RegexNode): RegexNode {
	let current = node;
	while (current.kind === 'group') {
		current = current.child;
	}
	return current;
}

function mergeRanges(a: readonly CodePointRange[], b: readonly CodePointRange[]): CodePointRange[] {
	if (a.length === 0) {
		return [...b];
	}
	if (b.length === 0) {
		return [...a];
	}
	const combined = [...a, ...b].sort((x, y) => x.start - y.start || x.end - y.end);
	const merged: CodePointRange[] = [combined[0]!];
	for (let i = 1; i < combined.length; i++) {
		const prev = merged[merged.length - 1]!;
		const curr = combined[i]!;
		if (curr.start <= prev.end + 1) {
			merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, curr.end) };
		} else {
			merged.push(curr);
		}
	}
	return merged;
}

function rangesOverlap(a: readonly CodePointRange[], b: readonly CodePointRange[]): boolean {
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i]!.end < b[j]!.start) {
			i++;
		} else if (b[j]!.end < a[i]!.start) {
			j++;
		} else {
			return true;
		}
	}
	return false;
}

function nullable(node: RegexNode): boolean {
	switch (node.kind) {
		case 'empty':
		case 'anchor':
		case 'lookahead':
			return true;
		case 'charSet':
			return false;
		case 'group':
			return nullable(node.child);
		case 'repeat':
			return node.min === 0 || nullable(node.child);
		case 'concat':
			return node.items.every(nullable);
		case 'alt':
			return node.branches.some(nullable);
	}
}

function first(node: RegexNode): readonly CodePointRange[] {
	switch (node.kind) {
		case 'empty':
		case 'anchor':
		case 'lookahead':
			return [];
		case 'charSet':
			return node.ranges;
		case 'group':
			return first(node.child);
		case 'repeat':
			return node.max === 0 ? [] : first(node.child);
		case 'alt':
			return node.branches.reduce<readonly CodePointRange[]>((acc, branch) => mergeRanges(acc, first(branch)), []);
		case 'concat': {
			let acc: readonly CodePointRange[] = [];
			for (const item of node.items) {
				acc = mergeRanges(acc, first(item));
				if (!nullable(item)) {
					break;
				}
			}
			return acc;
		}
	}
}

function chars(node: RegexNode): readonly CodePointRange[] {
	switch (node.kind) {
		case 'empty':
		case 'anchor':
		case 'lookahead':
			return [];
		case 'charSet':
			return node.ranges;
		case 'group':
			return chars(node.child);
		case 'repeat':
			return node.max === 0 ? [] : chars(node.child);
		case 'concat':
			return node.items.reduce<readonly CodePointRange[]>((acc, item) => mergeRanges(acc, chars(item)), []);
		case 'alt':
			return node.branches.reduce<readonly CodePointRange[]>((acc, branch) => mergeRanges(acc, chars(branch)), []);
	}
}

const isVariableRepeat = (node: RegexNode): node is Extract<RegexNode, { kind: 'repeat' }> =>
	node.kind === 'repeat' && (node.max === null || node.max > node.min);

function hasUnsafeRepeat(node: RegexNode, inMultiRepeat: boolean): boolean {
	switch (node.kind) {
		case 'empty':
		case 'charSet':
		case 'anchor':
			return false;
		case 'group':
		case 'lookahead':
			return hasUnsafeRepeat(node.child, inMultiRepeat);
		case 'repeat': {
			if (node.min > MAX_SAFE_REPEAT_BOUND || (node.max !== null && node.max > MAX_SAFE_REPEAT_BOUND)) {
				return true;
			}
			const variable = node.max === null || node.max > node.min;
			const multi = node.max === null || node.max > 1;
			if (inMultiRepeat && variable) {
				return true;
			}
			if (multi) {
				const inner = unwrap(node.child);
				if (inner.kind === 'alt') {
					const firstSets = inner.branches.map((branch) => first(unwrap(branch)));
					let nullableCount = 0;
					for (let i = 0; i < inner.branches.length; i++) {
						if (nullable(inner.branches[i]!)) {
							nullableCount++;
							if (nullableCount > 1) {
								return true;
							}
						}
						for (let j = i + 1; j < firstSets.length; j++) {
							if (rangesOverlap(firstSets[i]!, firstSets[j]!)) {
								return true;
							}
						}
					}
				}
			}
			return hasUnsafeRepeat(node.child, inMultiRepeat || multi);
		}
		case 'concat': {
			for (let i = 0; i < node.items.length; i++) {
				const ux = unwrap(node.items[i]!);
				if (isVariableRepeat(ux)) {
					const xChars = chars(ux.child);
					for (let j = i + 1; j < node.items.length; j++) {
						const uy = unwrap(node.items[j]!);
						if (isVariableRepeat(uy) && rangesOverlap(xChars, chars(uy.child))) {
							return true;
						}
						if (!nullable(node.items[j]!)) {
							break;
						}
					}
				}
			}
			return node.items.some((item) => hasUnsafeRepeat(item, inMultiRepeat));
		}
		case 'alt':
			return node.branches.some((branch) => hasUnsafeRepeat(branch, inMultiRepeat));
	}
}

function countBacktrackingRepeats(node: RegexNode, followFirst: readonly CodePointRange[]): number {
	switch (node.kind) {
		case 'empty':
		case 'charSet':
		case 'anchor':
			return 0;
		case 'group':
			return countBacktrackingRepeats(node.child, followFirst);
		case 'lookahead':
			return countBacktrackingRepeats(node.child, []);
		case 'alt':
			return node.branches.reduce((max, branch) => Math.max(max, countBacktrackingRepeats(branch, followFirst)), 0);
		case 'concat': {
			let total = 0;
			let suffixFirst = followFirst;
			for (let i = node.items.length - 1; i >= 0; i--) {
				const item = node.items[i]!;
				total += countBacktrackingRepeats(item, suffixFirst);
				suffixFirst = nullable(item) ? mergeRanges(first(item), suffixFirst) : first(item);
			}
			return total;
		}
		case 'repeat': {
			const childFollow = node.max === 1 ? followFirst : mergeRanges(first(node.child), followFirst);
			const inner = countBacktrackingRepeats(node.child, childFollow);
			const backtracks = isVariableRepeat(node) && (nullable(node.child) || rangesOverlap(chars(node.child), followFirst));
			return inner + (backtracks ? 1 : 0);
		}
	}
}

function startsWithStartAnchor(node: RegexNode): boolean {
	const current = unwrap(node);
	switch (current.kind) {
		case 'anchor':
			return current.anchor === 'start';
		case 'concat':
			return current.items.length > 0 && startsWithStartAnchor(current.items[0]!);
		case 'alt':
			return current.branches.every(startsWithStartAnchor);
		default:
			return false;
	}
}

function hasUnanchoredFollowedRepeat(node: RegexNode, hasFollowing: boolean): boolean {
	switch (node.kind) {
		case 'empty':
		case 'charSet':
		case 'anchor':
		case 'lookahead':
			return false;
		case 'group':
			return hasUnanchoredFollowedRepeat(node.child, hasFollowing);
		case 'alt':
			return node.branches.some((branch) => hasUnanchoredFollowedRepeat(branch, hasFollowing));
		case 'concat': {
			let following = hasFollowing;
			for (let i = node.items.length - 1; i >= 0; i--) {
				const item = node.items[i]!;
				if (hasUnanchoredFollowedRepeat(item, following)) {
					return true;
				}
				if (item.kind !== 'empty') {
					following = true;
				}
			}
			return false;
		}
		case 'repeat': {
			if (hasFollowing && isVariableRepeat(node) && (node.max === null || node.max > MAX_UNANCHORED_FOLLOWED_REPEAT)) {
				return true;
			}
			return hasUnanchoredFollowedRepeat(node.child, hasFollowing || node.max !== 1);
		}
	}
}

function isLinearSafe(tree: RegexNode): boolean {
	if (hasUnsafeRepeat(tree, false)) {
		return false;
	}
	if (countBacktrackingRepeats(tree, []) > 1) {
		return false;
	}
	const root = unwrap(tree);
	const branches = root.kind === 'alt' ? root.branches : [root];
	for (const branch of branches) {
		if (!startsWithStartAnchor(branch) && hasUnanchoredFollowedRepeat(branch, false)) {
			return false;
		}
	}
	return true;
}

/** Whether a pattern is in A2UI's portable regex subset and cannot backtrack catastrophically, as web_core's `regex` requires. */
export const safePattern = (pattern: unknown): boolean => {
	if (typeof pattern !== 'string') {
		return false;
	}
	try {
		new RegExp(pattern, 'u');
		const analysis = analyzeRegex(pattern);
		return analysis.ok && isLinearSafe(analysis.tree);
	} catch {
		return false;
	}
};

export type PureFunction = (args: Record<string, unknown>) => unknown;

/** Every function of the catalog that only computes, for one moment (`daysSince` counts to `now`). */
export function pureFunctions(now: Date): Record<string, PureFunction> {
	return {
		// Comparisons and arithmetic.
		equals: ({ a, b }) => same(a, b),
		notEquals: ({ a, b }) => !same(a, b),
		greaterThan: ({ a, b }) => number(a) > number(b),
		lessThan: ({ a, b }) => number(a) < number(b),
		add: ({ a, b }) => number(a) + number(b),
		subtract: ({ a, b }) => number(a) - number(b),
		multiply: ({ a, b }) => number(a) * number(b),
		divide: ({ a, b }) => (number(b) === 0 ? null : number(a) / number(b)),
		if: (args) => (args.condition ? args.then : args.else),
		// Strings.
		contains: ({ string, substring }) => text(string).includes(text(substring)),
		startsWith: ({ string, prefix }) => text(string).startsWith(text(prefix)),
		endsWith: ({ string, suffix }) => text(string).endsWith(text(suffix)),
		lower: ({ value }) => text(value).toLowerCase(),
		upper: ({ value }) => text(value).toUpperCase(),
		// Validation refuses these patterns; a build that never met it gets its text back unchanged.
		replace: ({ value, pattern, with: replacement }) => {
			const input = text(value);
			if (typeof pattern !== 'string' || !safePattern(pattern) || codePointCount(input) > MAX_REGEX_VALUE_CODE_POINTS) {
				return input;
			}
			const rep = text(replacement);
			if (rep.length > MAX_STRING_OUTPUT) {
				return input;
			}
			let out = '';
			let lastIndex = 0;
			for (const match of input.matchAll(new RegExp(pattern, 'gu'))) {
				const index = match.index ?? 0;
				const nextLen = out.length + (index - lastIndex) + rep.length;
				if (nextLen > MAX_STRING_OUTPUT) {
					return (out + input.slice(lastIndex, index) + rep).slice(0, MAX_STRING_OUTPUT);
				}
				out += input.slice(lastIndex, index) + rep;
				lastIndex = index + match[0].length;
			}
			const tail = input.slice(lastIndex);
			return out.length + tail.length > MAX_STRING_OUTPUT ? (out + tail).slice(0, MAX_STRING_OUTPUT) : out + tail;
		},
		count: ({ value }) => (typeof value === 'string' || Array.isArray(value) ? value.length : 0),
		join: ({ values, separator }) => {
			const sep = separator === undefined ? ', ' : text(separator);
			let out = '';
			let firstItem = true;
			for (const item of list(values)) {
				const part = text(item);
				if (!part) {
					continue;
				}
				const add = firstItem ? part : sep + part;
				firstItem = false;
				if (out.length + add.length > MAX_STRING_OUTPUT) {
					return (out + add).slice(0, MAX_STRING_OUTPUT);
				}
				out += add;
			}
			return out;
		},
		// Lists; "by" is a JSON Pointer into each item ("" for the item itself).
		filter: ({ items, by, equals }) => list(items).filter((item) => same(readPointer(item, String(by ?? '')), equals)),
		map: ({ items, by }) => list(items).map((item) => readPointer(item, String(by ?? '')) ?? null),
		distinct: ({ items, by }) => {
			const seen = new Set<string>();
			return list(items).filter((item) => {
				const key = JSON.stringify(readPointer(item, String(by ?? '')) ?? null);
				return seen.has(key) ? false : (seen.add(key), true);
			});
		},
		sort: ({ items, by, descending }) =>
			[...list(items)].sort((a, b) => {
				const x = readPointer(a, String(by ?? ''));
				const y = readPointer(b, String(by ?? ''));
				const order = typeof x === 'number' && typeof y === 'number' ? x - y : text(x).localeCompare(text(y));
				return descending ? -order : order;
			}),
		slice: ({ items, start, end }) => list(items).slice(number(start ?? 0), end === undefined || end === null ? undefined : number(end)),
		daysSince: ({ value }) => {
			const time = typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN;
			return Number.isNaN(time) ? null : Math.floor((now.getTime() - time) / DAY);
		},
	};
}
