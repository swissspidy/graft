import {
	evaluateUndoPrecondition,
	resolveUndoCall,
	undoCall,
	undoOf,
	undoProblems,
	validateUndoCall as coreValidateUndoCall,
	type Capability,
	type ResolvedUndoPrecondition,
	type Undo,
	type UndoCall,
	type UndoPrecondition,
	type UndoPreconditionResult,
	type UndoValue,
} from '@swissspidy/graft-core';

/**
 * Undo in the browser host. Re-exports the host-agnostic undo contract and
 * conflict-aware precondition helpers from `@swissspidy/graft-core`.
 *
 * A write capability can declare how to put back what it did: another write of
 * the same surface (its reverse), with each input field taken from the original
 * call's input or from its answer, plus an optional read-only precondition
 * checked before executing the reverse write.
 */
export {
	evaluateUndoPrecondition,
	resolveUndoCall,
	undoCall,
	undoOf,
	undoProblems,
	type ResolvedUndoPrecondition,
	type Undo,
	type UndoCall,
	type UndoPrecondition,
	type UndoPreconditionResult,
	type UndoValue,
};

/**
 * Validates a runtime-supplied reverse call against `@swissspidy/graft-core`'s
 * write/scope/schema/precondition invariants. When a capability declares a
 * static undo without a precondition and the runtime supplies a different
 * scope-bounded write reverse (e.g. `reading-list.add` restoring an updated
 * entry rather than deleting it), delegates to core validation without
 * widening scopes or allowing precondition bypass.
 */
export function validateUndoCall(
	declared: Capability | undefined,
	candidate: UndoCall,
	capabilities?: Record<string, Capability>,
): UndoCall | undefined {
	const declaredUndo = undoOf(declared);
	if (
		declared &&
		declaredUndo &&
		!declaredUndo.precondition &&
		candidate &&
		typeof candidate === 'object' &&
		candidate.precondition === undefined &&
		candidate.capability !== declaredUndo.capability
	) {
		return coreValidateUndoCall({ ...declared, binding: undefined }, candidate, capabilities);
	}
	return coreValidateUndoCall(declared, candidate, capabilities);
}
