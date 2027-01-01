import buildSchema from '../../../../schemas/build.schema.json' with { type: 'json' };
import { describeSchemaError } from '../schema-errors.ts';
import { lazyValidator, type Validator } from '../schema.ts';
import type { BuildFormat } from '../build/format.ts';
import { extractRefs } from '../build/refs.ts';
import type { Build, Check } from '../build/types.ts';
import { validateBuild } from '../build/validate.ts';
import { buildHash } from '../build/hash.ts';
import { hashSurface, sha256 } from '../surface/hash.ts';
import { expectationProblem } from '../verifier/run.ts';
import { auditChecks } from '../verifier/strength.ts';
import { assembleChecks, assembleUnverifiable } from './assemble.ts';
import { checksPrompt, checksSystem, describeTriggers, TRIGGER_VOCABULARY } from './prompt.ts';
import { checksOutputSchema } from './schemas.ts';
import type { CompileAttempt, CompileOptions, CompileResult } from './types.ts';

export const COMPILER_VERSION = 'graft-compiler/0.1.0';

// The check definition, with the definitions it refers to.
const validateCheck: Validator = lazyValidator({ $defs: buildSchema.$defs, $ref: '#/$defs/check' });

const validateBuildShape: Validator = lazyValidator(buildSchema);

/** Ensures the caller's format supports compiling. */
function compileFormat(format: BuildFormat): BuildFormat {
	if (!format.compiler) {
		throw new Error(`The ${format.name} format has no compiler.`);
	}
	return format;
}

/**
 * Compiles a spec into a build for one surface, in two phases:
 *
 * 1. Checks: the model turns the acceptance criteria into executable checks,
 *    without seeing any implementation. They are then frozen (or passed in
 *    from an earlier build of the same spec version).
 * 2. UI: the model builds the UI (in its format) and data sources against
 *    the frozen checks. Each candidate is assembled, validated against the surface and
 *    spec, and verified; problems go back to the model until it passes or
 *    the attempts run out.
 *
 * The model never sees or edits the checks it is graded by after phase 1.
 */
export async function compileSpec(options: CompileOptions): Promise<CompileResult> {
	const { spec, surface, model, host } = options;
	const format = compileFormat(options.format);
	const maxAttempts = options.maxAttempts ?? 3;
	const attempts: CompileAttempt[] = [];

	// Phase 1: checks.
	let checks = options.checks;
	if (!checks) {
		const base = checksSystem(spec, surface, host);
		const system = format.compiler!.checksSystem?.(base, spec, surface) ?? base;
		const schema = checksOutputSchema(spec);
		let feedback: string[] = [];
		for (let attempt = 1; attempt <= maxAttempts && !checks; attempt++) {
			options.onEvent?.({ type: 'request', purpose: 'checks', attempt });
			const response = await model.generate({ purpose: 'checks', system, prompt: checksPrompt(spec, feedback), schema });
			const unverifiable = assembleUnverifiable(response.output);
			if (unverifiable.length > 0) {
				const problems = unverifiable.map((u) => `Criterion "${u.criterion}" cannot be checked: ${u.reason}`);
				attempts.push({ phase: 'checks', problems, diagnostics: [] });
				options.onEvent?.({ type: 'rejected', purpose: 'checks', attempt, problems });
				return { ok: false, unverifiable, attempts };
			}
			const assembled = assembleChecks(response.output);
			const problems = [...assembled.problems];
			if (assembled.value) {
				problems.push(...checkProblems(assembled.value, spec.criteria.map((c) => c.id), host.implicitUsers));
				problems.push(...auditChecks(spec, assembled.value, { surface }).filter((d) => d.severity === 'error').map((d) => d.message));
			}
			attempts.push({ phase: 'checks', problems, diagnostics: [] });
			if (problems.length === 0) {
				checks = assembled.value;
			} else {
				options.onEvent?.({ type: 'rejected', purpose: 'checks', attempt, problems });
				feedback = problems;
			}
		}
		if (!checks) {
			return { ok: false, attempts };
		}
	}

	// Phase 2: the UI and data against the frozen checks.
	const ui = format.compiler!;
	// Triggers belong to the envelope, like data sources: core asks for them next to the format's UI.
	const triggers = Object.keys(spec.manifest.triggers ?? {}).length > 0;
	const system = triggers ? [ui.system(spec, surface, host.notes), TRIGGER_VOCABULARY, describeTriggers(spec, surface)].join('\n\n') : ui.system(spec, surface, host.notes);
	const schema = triggers ? withTriggers(ui.schema(spec, surface)) : ui.schema(spec, surface);
	const surfaceHash = surface.hash ?? (await hashSurface(surface));
	let feedback: string[] = [];
	let candidate: Build | undefined;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		options.onEvent?.({ type: 'request', purpose: 'ui', attempt });
		const previousTriggers = triggers && options.previous?.triggers ? `\n\nThe triggers of the build being replaced:\n${JSON.stringify(options.previous.triggers)}` : '';
		const prompt = ui.prompt(spec, checks, options.previous, feedback) + previousTriggers;
		const response = await model.generate({ purpose: 'ui', system, prompt, schema });
		const assembled = ui.assemble(response.output, surface);
		if (triggers && assembled.value) {
			const parsed = assembleTriggers(response.output);
			if (parsed.value) {
				assembled.value = { ...assembled.value, triggers: parsed.value };
			} else {
				assembled.problems.push(...parsed.problems);
				delete assembled.value;
			}
		}
		if (!assembled.value) {
			attempts.push({ phase: 'ui', problems: assembled.problems, diagnostics: [] });
			options.onEvent?.({ type: 'rejected', purpose: 'ui', attempt, problems: assembled.problems });
			feedback = assembled.problems;
			continue;
		}

		const provenance: Build['provenance'] = {
			compiler: options.compilerVersion ?? COMPILER_VERSION,
			model: response.model,
			promptHash: `sha256:${await sha256(system + '\n\n' + prompt)}`,
			strategy: options.previous ? 'regenerated' : 'compiled',
		};
		if (options.previous) {
			provenance.replaces = await buildHash(options.previous);
		}
		candidate = {
			graft: 1,
			spec: { id: spec.manifest.id, hash: options.specHash },
			surface: { host: surface.host, hostVersion: surface.hostVersion, hash: surfaceHash },
			mount: spec.manifest.mount,
			data: {},
			ui: { protocol: '', catalogId: '' },
			events: {},
			...assembled.value,
			checks,
			refs: { slot: spec.manifest.mount.slot, capabilities: [], scopes: [], catalog: {} },
			provenance,
		};
		if (validateBuildShape(candidate) && format.handles(candidate)) {
			candidate.refs = extractRefs(candidate, surface, format);
		}

		const validation = await validateBuild(candidate, surface, { format, spec: { spec, hash: options.specHash } });
		const errors = validation.diagnostics.filter((d) => d.severity === 'error');
		if (errors.length > 0) {
			const problems = errors.map((d) => `${d.path ?? ''}: ${d.message}`);
			attempts.push({ phase: 'ui', problems, diagnostics: validation.diagnostics });
			options.onEvent?.({ type: 'rejected', purpose: 'ui', attempt, problems });
			feedback = problems;
			continue;
		}

		if (!options.verify) {
			attempts.push({ phase: 'ui', problems: [], diagnostics: validation.diagnostics });
			const checkAudit = auditChecks(spec, checks, { surface, build: candidate });
			return { ok: true, build: candidate, checks, ...(checkAudit.length > 0 ? { checkAudit } : {}), attempts };
		}
		const verification = await options.verify(candidate);
		options.onEvent?.({ type: 'verified', attempt, passed: verification.passed });
		const problems = [
			...verification.results.filter((r) => !r.passed).flatMap((r) => r.failures.map((f) => `Check for "${r.criterion}": ${f}`)),
			...verification.unchecked.map((id) => `Criterion "${id}" has no check.`),
		];
		attempts.push({ phase: 'ui', problems, diagnostics: validation.diagnostics, verification });
		if (verification.passed) {
			const checkAudit = auditChecks(spec, checks, { surface, build: candidate });
			return { ok: true, build: candidate, checks, verification, ...(checkAudit.length > 0 ? { checkAudit } : {}), attempts };
		}
		options.onEvent?.({ type: 'rejected', purpose: 'ui', attempt, problems });
		feedback = problems;
	}

	const checkAudit = auditChecks(spec, checks, { surface, ...(candidate ? { build: candidate } : {}) });
	const result: CompileResult = { ok: false, checks, ...(checkAudit.length > 0 ? { checkAudit } : {}), attempts };
	if (candidate) {
		result.build = candidate;
	}
	const last = attempts.at(-1)?.verification;
	if (last) {
		result.verification = last;
	}
	return result;
}

/** The format's output schema with the triggers next to it, as a JSON string (expressions are recursive). */
function withTriggers(schema: Record<string, unknown>): Record<string, unknown> {
	const properties = (schema.properties as Record<string, unknown> | undefined) ?? {};
	const required = (schema.required as string[] | undefined) ?? [];
	return {
		...schema,
		properties: { ...properties, triggers_json: { type: 'string', description: 'JSON object: the triggers, by trigger id.' } },
		required: [...required, 'triggers_json'],
	};
}

function assembleTriggers(output: unknown): { value?: NonNullable<Build['triggers']>; problems: string[] } {
	const text = (output as { triggers_json?: unknown } | null)?.triggers_json;
	try {
		const value = JSON.parse(typeof text === 'string' ? text : '') as unknown;
		if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
			const invalid = Object.entries(value)
				.filter(([, entry]) => typeof entry !== 'object' || entry === null || Array.isArray(entry))
				.map(([id]) => id);
			if (invalid.length > 0) {
				return { problems: [`Each trigger in triggers_json must be an object (not ${invalid.map((id) => `"${id}"`).join(', ')}).`] };
			}
			return { value: value as NonNullable<Build['triggers']>, problems: [] };
		}
		return { problems: ['triggers_json must be a JSON object keyed by trigger id.'] };
	} catch (error) {
		return { problems: [`triggers_json is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`] };
	}
}

function checkProblems(checks: Check[], criteria: string[], implicitUsers: readonly string[] = []): string[] {
	const problems: string[] = [];
	checks.forEach((check, i) => {
		if (!validateCheck(check)) {
			problems.push(`Check ${i + 1} (${check.criterion}) is malformed: ${(validateCheck.errors ?? []).map((e) => describeSchemaError(e, '', 'the check')).join(' ')}.`);
			return;
		}
		if (!criteria.includes(check.criterion)) {
			problems.push(`Check ${i + 1} references unknown criterion "${check.criterion}". Known criteria: ${criteria.join(', ')}.`);
			return;
		}
		// Caught here, a viewer missing from the fixtures costs a checks attempt instead of every UI attempt.
		// Hosts only render for fixture users (plus any implicit viewer the host sandbox always provides).
		const users = (check.fixtures as { users?: unknown } | undefined)?.users;
		if (check.view_as !== undefined) {
			const aliases = Array.isArray(users)
				? users.map((user) => (user as { as?: unknown } | null)?.as)
				: users && typeof users === 'object'
					? Object.keys(users)
					: [];
			if (!aliases.includes(check.view_as) && !implicitUsers.includes(check.view_as)) {
				if (implicitUsers.length > 0) {
					const builtIn = implicitUsers.map((user) => `"${user}"`).join(', ');
					problems.push(`Check ${i + 1} (${check.criterion}) views as "${check.view_as}", who is not in its fixtures' users or the host's implicit users (${builtIn}); view as one of them or add that user to fixtures' users.`);
				} else {
					problems.push(`Check ${i + 1} (${check.criterion}) views as "${check.view_as}", who is not in its fixtures' users; add that user or view as one of them.`);
				}
			}
		}
		for (const expectation of check.expect) {
			const problem = expectationProblem(expectation);
			if (problem) {
				problems.push(`Check ${i + 1} (${check.criterion}) has a malformed expectation: ${problem}`);
				continue;
			}
			if ('refused' in expectation && typeof expectation.refused === 'string') {
				const hasDirect = (check.steps ?? []).some(
					(step) => 'action' in step && step.action === expectation.refused && step.direct === true,
				);
				if (!hasDirect) {
					problems.push(`Check ${i + 1} (${check.criterion}) expects "${expectation.refused}" to be refused, but has no step {"action": "${expectation.refused}", "direct": true}.`);
				}
			}
			if ('invokeRefused' in expectation && typeof expectation.invokeRefused === 'string') {
				const hasInvoke = (check.steps ?? []).some((step) => 'invoke' in step && step.invoke === expectation.invokeRefused);
				if (!hasInvoke) {
					problems.push(`Check ${i + 1} (${check.criterion}) expects invoking "${expectation.invokeRefused}" to be refused, but has no step {"invoke": "${expectation.invokeRefused}"}.`);
				}
			}
			if ('returned' in expectation || 'returnedMatches' in expectation || 'returnedExcludesKeys' in expectation) {
				const hasInvoke = (check.steps ?? []).some((step) => 'invoke' in step);
				if (!hasInvoke) {
					problems.push(`Check ${i + 1} (${check.criterion}) checks an invoked return value, but has no "invoke" step.`);
				}
			}
		}
	});
	for (const id of criteria) {
		if (!checks.some((check) => check.criterion === id)) {
			problems.push(`Criterion "${id}" has no check.`);
		}
	}
	return problems;
}

export { buildHash };
