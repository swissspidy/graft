import type {
	AndExpr,
	Binding,
	BucketExpr,
	CallRef,
	CanExpr,
	ClampExpr,
	CoalesceExpr,
	CompareExpr,
	CompareOp,
	CountExpr,
	DataRef,
	DaysSinceExpr,
	EqExpr,
	Expression,
	FilterExpr,
	IfExpr,
	InputRef,
	ItemRef,
	MapExpr,
	NotExpr,
	OmitExpr,
	OrExpr,
	PickExpr,
	SlotRef,
	TargetRef,
	TruncateExpr,
	Value,
} from './types.ts';

/** Property names that must never be read or written through expressions or bridge payloads. */
export const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Whether a dotted path contains any prototype-pollution segment (`__proto__`, `constructor`, `prototype`). */
export function hasUnsafePath(path: string): boolean {
	if (path === '') {
		return false;
	}
	return path.split('.').some((segment) => UNSAFE_KEYS.has(segment));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKey(value: unknown, key: string): value is Record<string, unknown> {
	if (!isRecord(value)) {
		return false;
	}
	const keys = Object.keys(value);
	return keys.length === 1 && keys[0] === key;
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isNumberArray = (value: unknown): value is number[] => Array.isArray(value) && value.every((item) => typeof item === 'number');

export const isDataRef = (v: unknown): v is DataRef => hasOnlyKey(v, '$data') && typeof v.$data === 'string';
export const isSlotRef = (v: unknown): v is SlotRef => hasOnlyKey(v, '$slot') && typeof v.$slot === 'string';
export const isTargetRef = (v: unknown): v is TargetRef => hasOnlyKey(v, '$target') && typeof v.$target === 'string';
export const isInputRef = (v: unknown): v is InputRef => hasOnlyKey(v, '$input') && typeof v.$input === 'string';
export const isCallRef = (v: unknown): v is CallRef => hasOnlyKey(v, '$call') && typeof v.$call === 'string' && v.$call.length > 0;
export const isItemRef = (v: unknown): v is ItemRef => hasOnlyKey(v, '$item') && typeof v.$item === 'string';

export const isCan = (v: unknown): v is CanExpr => {
	if (!isRecord(v) || typeof v.$can !== 'string') {
		return false;
	}
	const keys = Object.keys(v);
	return keys.every((key) => key === '$can' || key === 'on');
};

export const isEq = (v: unknown): v is EqExpr => hasOnlyKey(v, '$eq') && Array.isArray(v.$eq) && v.$eq.length === 2;
export const isAnd = (v: unknown): v is AndExpr => hasOnlyKey(v, '$and') && Array.isArray(v.$and) && v.$and.length >= 1;
export const isOr = (v: unknown): v is OrExpr => hasOnlyKey(v, '$or') && Array.isArray(v.$or) && v.$or.length >= 1;
export const isNot = (v: unknown): v is NotExpr => hasOnlyKey(v, '$not');
export const COMPARE_OPS: CompareOp[] = ['$gt', '$gte', '$lt', '$lte'];
export const compareOp = (v: unknown): CompareOp | undefined => {
	if (!isRecord(v)) {
		return undefined;
	}
	const keys = Object.keys(v);
	if (keys.length !== 1) {
		return undefined;
	}
	const op = COMPARE_OPS.find((candidate) => candidate === keys[0]);
	return op && Array.isArray(v[op]) && (v[op] as unknown[]).length === 2 ? op : undefined;
};
export const isCompare = (v: unknown): v is CompareExpr => compareOp(v) !== undefined;
export const isIf = (v: unknown): v is IfExpr => hasOnlyKey(v, '$if') && Array.isArray(v.$if) && v.$if.length === 3;
export const isDaysSince = (v: unknown): v is DaysSinceExpr => hasOnlyKey(v, '$daysSince');

export const isPick = (v: unknown): v is PickExpr =>
	hasOnlyKey(v, '$pick') && Array.isArray(v.$pick) && v.$pick.length === 2 && isStringArray(v.$pick[1]);
export const isOmit = (v: unknown): v is OmitExpr =>
	hasOnlyKey(v, '$omit') && Array.isArray(v.$omit) && v.$omit.length === 2 && isStringArray(v.$omit[1]);
export const isFilter = (v: unknown): v is FilterExpr => hasOnlyKey(v, '$filter') && Array.isArray(v.$filter) && v.$filter.length === 2;
export const isMap = (v: unknown): v is MapExpr => hasOnlyKey(v, '$map') && Array.isArray(v.$map) && v.$map.length === 2;
export const isCount = (v: unknown): v is CountExpr => hasOnlyKey(v, '$count');
export const isBucket = (v: unknown): v is BucketExpr =>
	hasOnlyKey(v, '$bucket') &&
	Array.isArray(v.$bucket) &&
	v.$bucket.length === 3 &&
	isNumberArray(v.$bucket[1]) &&
	v.$bucket[1].length >= 1 &&
	isStringArray(v.$bucket[2]) &&
	v.$bucket[2].length >= 2;
export const isClamp = (v: unknown): v is ClampExpr =>
	hasOnlyKey(v, '$clamp') &&
	Array.isArray(v.$clamp) &&
	v.$clamp.length === 3 &&
	typeof v.$clamp[1] === 'number' &&
	typeof v.$clamp[2] === 'number';
export const isTruncate = (v: unknown): v is TruncateExpr =>
	hasOnlyKey(v, '$truncate') && Array.isArray(v.$truncate) && v.$truncate.length === 2 && typeof v.$truncate[1] === 'number';
export const isCoalesce = (v: unknown): v is CoalesceExpr =>
	hasOnlyKey(v, '$coalesce') && Array.isArray(v.$coalesce) && v.$coalesce.length >= 1;

export const isBinding = (v: unknown): v is Binding =>
	isDataRef(v) || isSlotRef(v) || isTargetRef(v) || isInputRef(v) || isCallRef(v) || isItemRef(v);
/** Values only known when evaluated: bindings and the expressions computed from them. */
export const isDynamic = (v: unknown): boolean =>
	isBinding(v) ||
	isCan(v) ||
	isEq(v) ||
	isAnd(v) ||
	isOr(v) ||
	isNot(v) ||
	isIf(v) ||
	isDaysSince(v) ||
	isCompare(v) ||
	isPick(v) ||
	isOmit(v) ||
	isFilter(v) ||
	isMap(v) ||
	isCount(v) ||
	isBucket(v) ||
	isClamp(v) ||
	isTruncate(v) ||
	isCoalesce(v);
export const isExpression = (v: unknown): v is Expression =>
	isBinding(v) ||
	isCan(v) ||
	isEq(v) ||
	isAnd(v) ||
	isOr(v) ||
	isNot(v) ||
	isCompare(v) ||
	isIf(v) ||
	isDaysSince(v) ||
	isPick(v) ||
	isOmit(v) ||
	isFilter(v) ||
	isMap(v) ||
	isCount(v) ||
	isBucket(v) ||
	isClamp(v) ||
	isTruncate(v) ||
	isCoalesce(v);

/** Visits every value (depth first, parents before children) with its JSON pointer and loop scope. */
export function walkValue(
	value: Value | undefined,
	path: string,
	visit: (value: Value, path: string, context: { inLoop: boolean }) => void,
	inLoop = false,
): void {
	if (value === undefined) {
		return;
	}
	visit(value, path, { inLoop });
	if (isFilter(value)) {
		visit(value.$filter as unknown as Value, `${path}/$filter`, { inLoop });
		walkValue(value.$filter[0], `${path}/$filter/0`, visit, inLoop);
		walkValue(value.$filter[1], `${path}/$filter/1`, visit, true);
		return;
	}
	if (isMap(value)) {
		visit(value.$map as unknown as Value, `${path}/$map`, { inLoop });
		walkValue(value.$map[0], `${path}/$map/0`, visit, inLoop);
		walkValue(value.$map[1], `${path}/$map/1`, visit, true);
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, i) => walkValue(item, `${path}/${i}`, visit, inLoop));
	} else if (isRecord(value)) {
		for (const [key, item] of Object.entries(value)) {
			walkValue(item as Value, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, visit, inLoop);
		}
	}
}

/** Reads a dotted path (`a.b.0`) from a value. An empty path returns the value. Blocks prototype keys. */
export function getPath(value: unknown, path: string): unknown {
	if (path === '') {
		return value;
	}
	let current: unknown = value;
	for (const segment of path.split('.')) {
		if (UNSAFE_KEYS.has(segment)) {
			return undefined;
		}
		if (current === null || current === undefined) {
			return undefined;
		}
		if (Array.isArray(current) && /^\d+$/.test(segment)) {
			const index = Number(segment);
			if (!Object.hasOwn(current, index) || !Object.prototype.propertyIsEnumerable.call(current, index)) {
				return undefined;
			}
			current = current[index];
		} else if (isRecord(current) && Object.hasOwn(current, segment) && Object.prototype.propertyIsEnumerable.call(current, segment)) {
			current = current[segment];
		} else {
			return undefined;
		}
	}
	return current;
}
