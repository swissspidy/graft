import { UNSAFE_KEYS } from '../build/expressions.ts';
import type { UiCompiler } from '../build/format.ts';
import type { Build, Check } from '../build/types.ts';
import { describeSpec, describeSurface } from '../compiler/prompt.ts';
import type { Spec } from '../spec/types.ts';
import type { Surface } from '../surface/types.ts';
import { BRIDGE_CATALOG_ID, BRIDGE_PROTOCOL, isBridgeBuild, type BridgeMethod } from './types.ts';

const BRIDGE_CHECKS_GUIDANCE = `This customization is a non-UI declarative bridge (graft-bridge/1.0), NOT a visual UI.
- Write steps using {"invoke": "<methodName>", "input": {...}, "userActivation": true|false}. Omit "userActivation" or set false to test passive/unactivated refusal; set "userActivation": true when the criterion tests a user-activated call.
- Write expectations using:
  - {"returned": <exact JSON value>}
  - {"returnedMatches": {<partial top-level fields expected on the returned object>}}
  - {"returnedExcludesKeys": ["url", ...]} (proves those keys never appear anywhere in the returned value, recursively)
  - {"invokeRefused": "<methodName>", "code": "<optional refusal code such as graft_user_activation_required or graft_cooldown>"}
  - plus any host assertions (tabs, bookmarks, storage, etc.).
- Do NOT write UI-only expectations (rows, columns, text, cell, input, action).`;

const BRIDGE_SYSTEM_VOCABULARY = `You compile a Graft spec into a declarative, zero-JavaScript graft-bridge/1.0 build.
Every method you emit is pure data:
- "name": camelCase identifier matching ^[a-z][a-zA-Z0-9_]{0,63}$ (never __proto__, constructor, prototype).
- "input_json": JSON Schema object describing allowed caller input (prefer additionalProperties: false).
- "output_json": JSON Schema object describing the redacted/quantized return value (additionalProperties: false).
- "guards_json": optional JSON object (or "" for none) with optional "userActivation": true, "cooldownMs": <int >= 0>, "rateLimit": {"maxCalls": <int >= 1>, "windowMs": <int >= 1>}. Never weaken a capability's userActivation guard.
- "calls_json": JSON array of 0..5 steps: [{"as": "<alias>", "call": "<capability>", "input": <expr>, "when": <optional bool expr>}].
- "return_json": JSON expression producing the method's output.

Allowed expression operators (NO JavaScript, NO $eval/$fn/$js):
- Bindings: {"$input": "path"}, {"$call": "alias.path"}, {"$item": "path"} (inside $filter/$map only), {"$slot": "prop"}, {"$can": "scope", "on": <expr>}
- Logic & comparison: {"$eq": [a, b]}, {"$and": [...]}, {"$or": [...]}, {"$not": x}, {"$gt"|"$gte"|"$lt"|"$lte": [a, b]}, {"$if": [cond, then, else]}, {"$daysSince": date}
- Projection, redaction & quantization:
  - {"$pick": [objOrArr, ["k1", ...]]}, {"$omit": [objOrArr, ["k1", ...]]}
  - {"$filter": [list, predicate]}, {"$map": [list, template]}, {"$count": list} (arrays capped at 500 elements)
  - {"$bucket": [num, [t1, t2, ...], ["l0", "l1", "l2", ...]]} (strictly ascending thresholds, labels.length === thresholds.length + 1)
  - {"$clamp": [num, min, max]}, {"$truncate": [str, maxChars]}, {"$coalesce": [a, b, ...]}

Top-level "data" and "events" are always empty ({}) for graft-bridge/1.0.`;

interface RawBridgeMethodOutput {
	name: string;
	description?: string;
	input_json: string;
	output_json: string;
	guards_json?: string;
	calls_json: string;
	return_json: string;
}

function parseJsonField(raw: unknown, label: string, problems: string[]): unknown {
	if (typeof raw !== 'string') {
		problems.push(`${label} must be a JSON string.`);
		return undefined;
	}
	try {
		return JSON.parse(raw) as unknown;
	} catch (err) {
		problems.push(`${label} is not valid JSON: ${err instanceof Error ? err.message : String(err)}.`);
		return undefined;
	}
}

/** Compiler phase for `graft-bridge/1.0` builds (used by `compileSpec`). */
export function bridgeCompiler(): UiCompiler {
	return {
		checksSystem(base: string): string {
			return `${base}\n\n${BRIDGE_CHECKS_GUIDANCE}`;
		},
		system(spec: Spec, surface: Surface, notes?: string): string {
			return [
				BRIDGE_SYSTEM_VOCABULARY,
				describeSurface(spec, surface),
				...(notes ? [`Host notes:\n${notes}`] : []),
			].join('\n\n');
		},
		prompt(spec: Spec, checks: Check[], previous: Build | undefined, feedback: string[]): string {
			const lines = [
				'Compile this spec into graft-bridge/1.0 methods that satisfy every frozen check.',
				'',
				describeSpec(spec),
				'',
				'Frozen checks your methods must pass:',
				JSON.stringify(checks, null, 2),
			];
			if (previous && isBridgeBuild(previous)) {
				lines.push('', 'Previous bridge methods for reference:', JSON.stringify(previous.ui.methods, null, 2));
			}
			if (feedback.length > 0) {
				lines.push('', 'Your previous attempt was rejected:', ...feedback.map((f) => `- ${f}`), 'Fix every problem.');
			}
			return lines.join('\n');
		},
		schema(): Record<string, unknown> {
			return {
				type: 'object',
				additionalProperties: false,
				required: ['methods'],
				properties: {
					methods: {
						type: 'array',
						minItems: 1,
						items: {
							type: 'object',
							additionalProperties: false,
							required: ['name', 'description', 'input_json', 'output_json', 'guards_json', 'calls_json', 'return_json'],
							properties: {
								name: { type: 'string' },
								description: { type: 'string' },
								input_json: { type: 'string' },
								output_json: { type: 'string' },
								guards_json: { type: 'string' },
								calls_json: { type: 'string' },
								return_json: { type: 'string' },
							},
						},
					},
				},
			};
		},
		assemble(output: unknown): { value?: Partial<Build>; problems: string[] } {
			const problems: string[] = [];
			if (typeof output !== 'object' || output === null || !Array.isArray((output as { methods?: unknown }).methods)) {
				return { problems: ['Model output must be an object containing a "methods" array.'] };
			}
			const rawMethods = (output as { methods: RawBridgeMethodOutput[] }).methods;
			if (rawMethods.length === 0) {
				return { problems: ['"methods" must contain at least one method.'] };
			}
			const methods: Record<string, BridgeMethod> = {};
			for (const [index, entry] of rawMethods.entries()) {
				if (typeof entry !== 'object' || entry === null || typeof entry.name !== 'string' || !entry.name.trim()) {
					problems.push(`methods[${index}].name must be a non-empty string.`);
					continue;
				}
				const name = entry.name.trim();
				if (UNSAFE_KEYS.has(name)) {
					problems.push(`methods[${index}].name "${name}" is a forbidden prototype property.`);
					continue;
				}
				if (Object.hasOwn(methods, name)) {
					problems.push(`Duplicate bridge method "${name}".`);
					continue;
				}
				const input = parseJsonField(entry.input_json, `methods.${name}.input_json`, problems);
				const outSchema = parseJsonField(entry.output_json, `methods.${name}.output_json`, problems);
				const calls = parseJsonField(entry.calls_json, `methods.${name}.calls_json`, problems);
				const ret = parseJsonField(entry.return_json, `methods.${name}.return_json`, problems);
				let guards: unknown;
				if (typeof entry.guards_json === 'string' && entry.guards_json.trim() !== '' && entry.guards_json.trim() !== 'null') {
					guards = parseJsonField(entry.guards_json, `methods.${name}.guards_json`, problems);
				}
				const methodDef: BridgeMethod = {
					...(typeof entry.description === 'string' && entry.description.trim() ? { description: entry.description.trim() } : {}),
					input: input as BridgeMethod['input'],
					output: outSchema as BridgeMethod['output'],
					...(guards !== undefined ? { guards: guards as BridgeMethod['guards'] } : {}),
					calls: calls as BridgeMethod['calls'],
					return: ret as BridgeMethod['return'],
				};
				methods[name] = methodDef;
			}
			if (problems.length > 0) {
				return { problems };
			}
			return {
				value: {
					ui: {
						protocol: BRIDGE_PROTOCOL,
						catalogId: BRIDGE_CATALOG_ID,
						methods,
					},
					events: {},
					data: {},
				},
				problems: [],
			};
		},
		content(build: Build): unknown {
			return isBridgeBuild(build) ? { methods: build.ui.methods } : build.ui;
		},
		answer(build: Build): unknown {
			if (!isBridgeBuild(build)) {
				return { methods: [] };
			}
			return {
				methods: Object.entries(build.ui.methods).map(([name, method]) => ({
					name,
					description: method.description ?? '',
					input_json: JSON.stringify(method.input),
					output_json: JSON.stringify(method.output),
					guards_json: method.guards ? JSON.stringify(method.guards) : '',
					calls_json: JSON.stringify(method.calls),
					return_json: JSON.stringify(method.return),
				})),
			};
		},
	};
}
