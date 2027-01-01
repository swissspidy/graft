import type { UiFormat } from '../build/format.ts';
import type { Build, Check } from '../build/types.ts';
import type { Spec } from '../spec/types.ts';
import type { Surface } from '../surface/types.ts';

/**
 * A build expressed as the compiler's model output (checks, and the UI in
 * its format), for scripted models in tests.
 * `dataInput` replaces data source inputs by name; `context` supplies the
 * target `surface`/`spec` when schema-dependent fields require them.
 */
export function modelAnswers(
	build: Build,
	format: UiFormat,
	dataInput?: Record<string, unknown>,
	context?: { surface?: Surface; spec?: Spec },
) {
	return {
		checks: {
			unverifiable: [],
			checks: build.checks.map((c: Check) => ({
				criterion: c.criterion,
				fixtures_json: JSON.stringify(c.fixtures ?? {}),
				view_as: c.view_as ?? '',
				advance_days: c.clock?.advanceDays ?? 0,
				steps_json: JSON.stringify(c.steps ?? []),
				expect_json: JSON.stringify(c.expect),
			})),
		},
		ui: formatAnswer(build, format, dataInput, context),
	};
}

function formatAnswer(
	build: Build,
	format: UiFormat,
	dataInput?: Record<string, unknown>,
	context?: { surface?: Surface; spec?: Spec },
): unknown {
	if (!format.compiler?.answer) {
		throw new Error(`The ${format.name} format cannot express a build as model output.`);
	}
	const answer = format.compiler.answer(build, dataInput, context);
	// Triggers are core's, next to the format's output.
	return build.triggers ? { ...(answer as object), triggers_json: JSON.stringify(build.triggers) } : answer;
}
