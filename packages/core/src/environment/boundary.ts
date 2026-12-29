import type { Diagnostic } from '../diagnostics.ts';

export const BOUNDARY_SCHEMA = 'sandbox-probe/1' as const;

export type BoundaryLevel = 'unmeasured' | 'not-earned' | 'L1' | 'L1.5';
export type RequiredBoundaryLevel = 'L1' | 'L1.5';

export interface ProbeCheck {
	name: string;
	passed: boolean;
	detail?: string;
}

export interface BoundaryReport {
	schema: typeof BOUNDARY_SCHEMA;
	level: BoundaryLevel;
	filesystem: string;
	processes: string;
	network: string;
	syscalls: string;
	measuredAt: string;
	checks: ProbeCheck[];
}

export interface BoundaryValidation {
	ok: boolean;
	report?: BoundaryReport;
	code?: string;
	diagnostics: Diagnostic[];
}

export interface BoundaryAdmissionOptions {
	minBoundary: RequiredBoundaryLevel;
}

const BOUNDARY_RANK: Record<BoundaryLevel, number> = {
	unmeasured: 0,
	'not-earned': 1,
	L1: 2,
	'L1.5': 3,
};

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function fail(code: string, path: string, message: string): BoundaryValidation {
	return {
		ok: false,
		code,
		diagnostics: [{ severity: 'error', code, path, message }],
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates the structural shape of a `sandbox-probe/1` report (all 4 levels allowed). */
export function validateBoundaryReport(value: unknown): BoundaryValidation {
	if (!isPlainRecord(value)) {
		return fail('boundary-invalid', '/', 'Boundary report must be an object.');
	}

	const diagnostics: Diagnostic[] = [];
	const error = (path: string, message: string) => {
		diagnostics.push({ severity: 'error', code: 'boundary-invalid', path, message });
	};

	if (value.schema !== BOUNDARY_SCHEMA) {
		error('/schema', `Boundary report schema must be "${BOUNDARY_SCHEMA}".`);
	}

	const level = value.level;
	if (typeof level !== 'string' || !Object.hasOwn(BOUNDARY_RANK, level)) {
		error('/level', 'Boundary report level must be one of "unmeasured", "not-earned", "L1", or "L1.5".');
	}

	for (const field of ['filesystem', 'processes', 'network', 'syscalls'] as const) {
		if (typeof value[field] !== 'string') {
			error(`/${field}`, `Boundary report field "${field}" must be a string.`);
		}
	}

	const measuredAt = value.measuredAt;
	if (
		typeof measuredAt !== 'string' ||
		measuredAt.length === 0 ||
		!ISO_TIMESTAMP_RE.test(measuredAt) ||
		Number.isNaN(Date.parse(measuredAt))
	) {
		error('/measuredAt', 'Boundary report "measuredAt" must be a non-empty ISO-8601 timestamp string.');
	}

	const checks: ProbeCheck[] = [];
	if (!Array.isArray(value.checks)) {
		error('/checks', 'Boundary report "checks" must be an array.');
	} else {
		value.checks.forEach((item, i) => {
			if (!isPlainRecord(item)) {
				error(`/checks/${i}`, 'Each probe check must be an object.');
				return;
			}
			if (typeof item.name !== 'string' || item.name.length === 0) {
				error(`/checks/${i}/name`, 'Probe check "name" must be a non-empty string.');
			}
			if (typeof item.passed !== 'boolean') {
				error(`/checks/${i}/passed`, 'Probe check "passed" must be a boolean.');
			}
			if (item.detail !== undefined && typeof item.detail !== 'string') {
				error(`/checks/${i}/detail`, 'Probe check "detail" must be a string when provided.');
			}
			if (
				typeof item.name === 'string' &&
				item.name.length > 0 &&
				typeof item.passed === 'boolean' &&
				(item.detail === undefined || typeof item.detail === 'string')
			) {
				checks.push(
					item.detail === undefined
						? { name: item.name, passed: item.passed }
						: { name: item.name, passed: item.passed, detail: item.detail },
				);
			}
		});
	}

	if (diagnostics.length > 0) {
		return { ok: false, code: diagnostics[0]!.code, diagnostics };
	}

	return {
		ok: true,
		report: {
			schema: BOUNDARY_SCHEMA,
			level: level as BoundaryLevel,
			filesystem: value.filesystem as string,
			processes: value.processes as string,
			network: value.network as string,
			syscalls: value.syscalls as string,
			measuredAt: measuredAt as string,
			checks,
		},
		diagnostics: [],
	};
}

/**
 * Checks whether a `sandbox-probe/1` boundary report satisfies the required
 * minimum isolation level (`L1` or `L1.5`). Fails closed on missing/unmeasured,
 * malformed, or insufficient reports. Does not fail `L1` merely because an
 * optional check (such as `seccomp-mode`) has `passed: false`.
 */
export function checkBoundaryAdmission(
	value: unknown,
	options: BoundaryAdmissionOptions,
): BoundaryValidation {
	if (
		!isPlainRecord(options) ||
		(options.minBoundary !== 'L1' && options.minBoundary !== 'L1.5')
	) {
		return fail('boundary-invalid', '/minBoundary', 'Minimum required boundary must be "L1" or "L1.5".');
	}

	if (value === null || value === undefined) {
		return fail('boundary-unmeasured', '/', 'Environment boundary has not been measured.');
	}

	const validation = validateBoundaryReport(value);
	if (!validation.ok || !validation.report) {
		return validation;
	}

	const { report } = validation;
	if (report.level === 'unmeasured') {
		return fail('boundary-unmeasured', '/level', 'Environment boundary has not been measured.');
	}
	if (report.level === 'not-earned') {
		return fail('boundary-not-earned', '/level', 'Environment did not earn a boundary isolation level.');
	}
	if (BOUNDARY_RANK[report.level] < BOUNDARY_RANK[options.minBoundary]) {
		return fail(
			'boundary-not-earned',
			'/level',
			`Environment boundary "${report.level}" does not meet required minimum "${options.minBoundary}".`,
		);
	}

	return { ok: true, report, diagnostics: [] };
}
