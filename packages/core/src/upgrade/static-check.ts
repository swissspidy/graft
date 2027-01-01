import type { UiFormat } from '../build/format.ts';
import { isSlotRef, walkValue } from '../build/expressions.ts';
import { dataSourceSubscriptionMode, isLiveDataSource } from '../build/subscriptions.ts';
import type { Build } from '../build/types.ts';
import { canonicalJson } from '../surface/hash.ts';
import type { Migration, Surface } from '../surface/types.ts';

export type RefKind = 'slot' | 'capability' | 'scope' | 'event';

export interface RefChange {
	kind: RefKind;
	/** The symbol's name. */
	symbol: string;
	change: 'removed' | 'changed' | 'deprecated';
	/** Only permission metadata changed (a capability's scopes); the UI is unaffected. */
	refsOnly?: boolean;
	/**
	 * The schemas changed compatibly: the capability or slot accepts at
	 * least what it did and still provides everything it did (for example a
	 * new optional field). The build is re-verified as it is.
	 */
	compatible?: boolean;
	/** A migration in the target surface covers this change. */
	migration?: Migration;
}

export type LadderStart = 'reverify' | 'migrate' | 'reanchor' | 'regenerate';

export interface StaticCheck {
	changes: RefChange[];
	/** Where the upgrade ladder starts (ADR 0001, section 7). */
	start: LadderStart;
}

// Structural parts only: titles and descriptions change with translations
// and copy edits without changing what a build can rely on.
const slotContract = (slot: Surface['slots'][string]) => ({ kind: slot.kind, options: slot.options, provides: slot.provides });
const slotCompatible = (before: Surface['slots'][string], after: Surface['slots'][string]) =>
	before.kind === after.kind &&
	compatibleSchema(before.options ?? {}, after.options ?? {}, 'accepts') &&
	compatibleSchema(before.provides ?? {}, after.provides ?? {}, 'provides');
function findMigration(migrations: Migration[], kind: RefKind, symbol: string): Migration | undefined {
	return migrations.find((m) => m.op === 'rename' && m.kind === kind && m.from === symbol);
}

/**
 * Diffs every surface symbol a build uses between the surface it was built
 * for and a new one. Pure and cheap: this decides where the upgrade ladder
 * starts.
 */
export function staticCheck(build: Build, from: Surface, to: Surface): StaticCheck {
	const migrations = to.migrations ?? [];
	const changes: RefChange[] = [];
	const add = (change: RefChange) => {
		const migration = findMigration(migrations, change.kind, change.symbol);
		changes.push(migration ? { ...change, migration } : change);
	};

	// Slot, including the slot props the build reads.
	const slotId = build.mount.slot;
	const oldSlot = Object.hasOwn(from.slots, slotId) ? from.slots[slotId] : undefined;
	const newSlot = Object.hasOwn(to.slots, slotId) ? to.slots[slotId] : undefined;
	if (!newSlot) {
		add({ kind: 'slot', symbol: slotId, change: 'removed' });
	} else if (newSlot.deprecated) {
		add({ kind: 'slot', symbol: slotId, change: 'deprecated' });
	} else if (!oldSlot || canonicalJson(slotContract(oldSlot)) !== canonicalJson(slotContract(newSlot))) {
		add({ kind: 'slot', symbol: slotId, change: 'changed', ...(oldSlot && slotCompatible(oldSlot, newSlot) ? { compatible: true } : {}) });
	}

	// Capabilities, the viewer's and the triggers'.
	const triggers = build.refs.triggers;
	for (const name of [...new Set([...build.refs.capabilities, ...(build.refs.subscriptions ?? []), ...(triggers?.capabilities ?? [])])].sort()) {
		const before = Object.hasOwn(from.capabilities, name) ? from.capabilities[name] : undefined;
		const after = Object.hasOwn(to.capabilities, name) ? to.capabilities[name] : undefined;
		if (!after) {
			add({ kind: 'capability', symbol: name, change: 'removed' });
		} else if (before && canonicalJson({ ...before, description: null, binding: null }) !== canonicalJson({ ...after, description: null, binding: null })) {
			const sameShape =
				before.kind === after.kind && canonicalJson(before.input) === canonicalJson(after.input) && canonicalJson(before.output) === canonicalJson(after.output);
			const compatible =
				!sameShape && before.kind === after.kind && compatibleSchema(before.input, after.input, 'accepts') && compatibleSchema(before.output, after.output, 'provides');
			add({ kind: 'capability', symbol: name, change: 'changed', ...(sameShape ? { refsOnly: true } : {}), ...(compatible ? { compatible: true } : {}) });
		}
	}

	// Scopes used by permission checks.
	for (const scope of build.refs.scopes) {
		if (!Object.hasOwn(to.scopes, scope)) {
			add({ kind: 'scope', symbol: scope, change: 'removed' });
		}
	}

	// What triggers rely on: that the host still lets them use their capabilities, and their events.
	if (triggers) {
		for (const name of triggers.capabilities) {
			if (Object.hasOwn(to.capabilities, name) && (!to.triggers?.capabilities.includes(name) || to.capabilities[name]?.guards?.userActivation === true)) {
				const existing = changes.find((c) => c.kind === 'capability' && c.symbol === name);
				if (!existing) {
					add({ kind: 'capability', symbol: name, change: 'changed' });
				} else if (existing.refsOnly || existing.compatible) {
					delete existing.refsOnly;
					delete existing.compatible;
				}
			}
		}
		for (const event of triggers.events) {
			const before = from.triggers?.events && Object.hasOwn(from.triggers.events, event) ? from.triggers.events[event] : undefined;
			const after = to.triggers?.events && Object.hasOwn(to.triggers.events, event) ? to.triggers.events[event] : undefined;
			if (!after) {
				add({ kind: 'event', symbol: event, change: 'removed' });
			} else if (before && canonicalJson(before.provides) !== canonicalJson(after.provides)) {
				add({ kind: 'event', symbol: event, change: 'changed', ...(compatibleSchema(before.provides, after.provides, 'provides') ? { compatible: true } : {}) });
			}
		}
	}

	// What live data sources rely on: that the capability stays subscribable, needs no user activation, and keeps any requested mode.
	for (const source of Object.values(build.data)) {
		if (!isLiveDataSource(source)) {
			continue;
		}
		const name = source.call;
		const after = Object.hasOwn(to.capabilities, name) ? to.capabilities[name] : undefined;
		if (!after) {
			continue;
		}
		const mode = dataSourceSubscriptionMode(source);
		const broken =
			after.kind !== 'read' ||
			!after.subscription ||
			after.guards?.userActivation === true ||
			(mode !== undefined && !after.subscription.modes.includes(mode));
		if (broken) {
			const existing = changes.find((c) => c.kind === 'capability' && c.symbol === name);
			if (!existing) {
				add({ kind: 'capability', symbol: name, change: 'changed' });
			} else if (existing.refsOnly || existing.compatible) {
				delete existing.refsOnly;
				delete existing.compatible;
			}
		}
	}

	return { changes, start: classify(changes) };
}

function classify(changes: RefChange[]): LadderStart {
	const relevant = changes.filter((c) => !c.refsOnly && !c.compatible);
	if (relevant.length === 0) {
		return 'reverify';
	}
	if (relevant.every((c) => c.migration)) {
		return 'migrate';
	}
	if (relevant.every((c) => c.kind === 'slot')) {
		return 'reanchor';
	}
	return 'regenerate';
}

// Keywords that document a schema without constraining it.
const ANNOTATIONS = new Set(['title', 'description', 'default', 'examples', '$comment']);

const typesOf = (schema: unknown): string[] => (typeof schema === 'string' ? [schema] : Array.isArray(schema) ? schema.map(String) : []);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const subset = (small: unknown[], large: unknown[]) => {
	const keys = new Set(large.map((v) => canonicalJson(v)));
	return small.every((v) => keys.has(canonicalJson(v)));
};

/**
 * Whether a schema change keeps what a build relies on, conservatively.
 * `accepts` (inputs, slot options): the new schema accepts every value the
 * old one did: types and enums may grow, required properties may not, and
 * no property goes away. `provides` (outputs, slot props): every value the
 * new one describes has what the old one promised: every property is still
 * there and still required where it was, and types and enums may only
 * shrink. Anything else (other keywords, combinators) must stay the same.
 */
export function compatibleSchema(before: unknown, after: unknown, mode: 'accepts' | 'provides'): boolean {
	if (canonicalJson(before ?? null) === canonicalJson(after ?? null)) {
		return true;
	}
	if (!isObject(before) || !isObject(after)) {
		return false;
	}
	const grows = (b: unknown[], a: unknown[]) => (mode === 'accepts' ? subset(b, a) : subset(a, b));
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (ANNOTATIONS.has(key)) {
			continue;
		}
		const b = before[key];
		const a = after[key];
		if (key === 'type' || key === 'enum') {
			// No type or enum allows anything: dropping one widens, adding one narrows.
			const list = (value: unknown) => (key === 'type' ? typesOf(value) : (value as unknown[]));
			const widened = a === undefined;
			const narrowed = b === undefined;
			if (widened || narrowed ? (mode === 'accepts') !== widened : !grows(list(b), list(a))) {
				return false;
			}
		} else if (key === 'required') {
			const br = (b as unknown[] | undefined) ?? [];
			const ar = (a as unknown[] | undefined) ?? [];
			if (!(mode === 'accepts' ? subset(ar, br) : subset(br, ar))) {
				return false;
			}
		} else if (key === 'properties') {
			const bp = isObject(b) ? b : {};
			const ap = isObject(a) ? a : {};
			for (const [name, schema] of Object.entries(bp)) {
				if (!Object.hasOwn(ap, name) || !compatibleSchema(schema, ap[name], mode)) {
					return false;
				}
			}
			if (isObject(before.additionalProperties)) {
				for (const [name, schema] of Object.entries(ap)) {
					if (!Object.hasOwn(bp, name) && !compatibleSchema(before.additionalProperties, schema, mode)) {
						return false;
					}
				}
			}
		} else if (key === 'additionalProperties') {
			const bEff = b === undefined ? true : b;
			const aEff = a === undefined ? true : a;
			if (isObject(bEff) || isObject(aEff)) {
				if (isObject(bEff) && isObject(aEff)) {
					if (!compatibleSchema(bEff, aEff, mode)) {
						return false;
					}
				} else if (mode === 'accepts') {
					if (bEff !== false && aEff !== true) {
						return false;
					}
				} else if (bEff !== true && aEff !== false) {
					return false;
				}
			} else if (mode === 'accepts' && bEff !== false && aEff === false) {
				// Inputs may not start refusing unknown fields; boolean outputs may gain or lose the promise freely.
				return false;
			}
		} else if (key === 'items') {
			if (!compatibleSchema(b ?? {}, a ?? {}, mode)) {
				return false;
			}
		} else if (canonicalJson(b ?? null) !== canonicalJson(a ?? null)) {
			return false;
		}
	}
	return true;
}

/** The slot props a build reads (first path segment of every `$slot`). */
export function slotPropsUsed(build: Build, format: UiFormat): string[] {
	const used = new Set<string>();
	const visit = (value: unknown) => {
		if (isSlotRef(value)) {
			used.add(value.$slot.split('.')[0] ?? '');
		}
	};
	format.slotPropsUsed(build).forEach((prop) => used.add(prop));
	for (const source of Object.values(build.data)) {
		walkValue(source.input, '', visit);
	}
	return [...used].sort();
}
