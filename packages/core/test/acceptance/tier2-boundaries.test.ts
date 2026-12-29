import { describe, expect, it } from 'vitest';
import * as core from '../../src/index.ts';
import type { Build, Check, Surface } from '../../src/index.ts';
import {
	assertGuardAllowed,
	assertGuardRefused,
	assertValidatorRefused,
	createMockSandbox,
	createTestClock,
	expectCeilingRefused,
	generateTestEd25519KeyPair,
	invokeBridgeMethod,
	loadSchema,
	makeAcceptanceSurface,
	makeBoundaryReport,
	makeBridgeBuild,
	makeBridgeSpec,
	makeMinimalUiFormat,
	makeVoiceboxBundle,
	requireCoreExport,
	resolveBoundaryValidator,
	resolveBridgeFormat,
	resolveChallengeSigners,
	resolveVoiceboxValidator,
	tamperSignature,
	type CreateGuardTrackerFn,
	type EnforceCeilingsFn,
	type ExtendedSurface,
} from './helpers.ts';

/**
 * Tier 2 Core Boundary & Security Acceptance Suite (26 tests).
 *
 * Verifies exact edge conditions, refusal codes, schema strictness,
 * preview guard isolation, static trigger validation, prototype-pollution
 * defenses, Ed25519 tampering detection, sandbox-probe/1 boundary refusals,
 * and voicebox-transport/1 path/digest/size rejections.
 */

describe('[@tier2] Core Boundary & Security Acceptance', () => {
	describe('[@tier2] Contract 1 — Guard & Ceiling Refusals', () => {
		it('T2-CORE-G1: refuses graft_user_activation_required without burning cooldown or rate-limit counters', () => {
			const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
			const clock = createTestClock(100_000);
			const tracker = createGuardTracker({ now: clock.now });
			const guards = {
				userActivation: true,
				cooldownMs: 5_000,
				rateLimit: { maxCalls: 1, windowMs: 60_000 },
			};

			assertGuardRefused(
				() => tracker.checkGuards('originA::ai.classify', guards, { now: clock.now(), userActivated: false }),
				'graft_user_activation_required',
			);
			assertGuardRefused(
				() => tracker.checkGuards('originA::ai.classify', guards, { now: clock.now() }),
				'graft_user_activation_required',
			);

			// Immediately afterwards with real user activation, the call MUST succeed:
			// prior activation refusals must not have consumed cooldown or rate-limit quota.
			assertGuardAllowed(
				tracker.checkGuards('originA::ai.classify', guards, { now: clock.now(), userActivated: true }),
			);
		});

		it('T2-CORE-G2: validateSurface forbids capabilities with guards.userActivation: true in surface.triggers.capabilities', async () => {
			const base = makeAcceptanceSurface();
			// Positive control: the same guarded surface WITHOUT listing ai.classify in triggers must be valid.
			const control = await core.validateSurface(base as Surface);
			expect(control.ok, JSON.stringify(control.diagnostics)).toBe(true);

			const surfaceWithActivatedTrigger: ExtendedSurface = {
				...base,
				triggers: {
					minInterval: 900,
					maxPerRun: 5,
					capabilities: ['ai.classify'],
					events: {
						'items.created': {
							title: 'Item created',
							provides: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
						},
					},
				},
			};

			const validated = await core.validateSurface(surfaceWithActivatedTrigger as Surface);
			expect(validated.ok).toBe(false);
			expect(validated.diagnostics.some((d) => d.severity === 'error')).toBe(true);
		});

		it('T2-CORE-G3: enforces exact cooldownMs boundary (refuses at t=1499, allows at t=1500)', () => {
			const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
			const clock = createTestClock(200_000);
			const tracker = createGuardTracker({ now: clock.now });
			const guards = { cooldownMs: 1500 };

			assertGuardAllowed(tracker.checkGuards('originA::notify', guards, { now: clock.now() }));

			clock.advance(1499);
			assertGuardRefused(
				() => tracker.checkGuards('originA::notify', guards, { now: clock.now() }),
				'graft_cooldown',
			);

			clock.advance(1);
			assertGuardAllowed(tracker.checkGuards('originA::notify', guards, { now: clock.now() }));
		});

		it('T2-CORE-G4: refuses 3rd call inside rateLimit window with graft_rate_limited', () => {
			const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
			const clock = createTestClock(300_000);
			const tracker = createGuardTracker({ now: clock.now });
			const guards = { rateLimit: { maxCalls: 2, windowMs: 60_000 } };

			assertGuardAllowed(tracker.checkGuards('originA::ai.extract', guards, { now: clock.now() }));
			clock.advance(5_000);
			assertGuardAllowed(tracker.checkGuards('originA::ai.extract', guards, { now: clock.now() }));
			clock.advance(5_000);

			assertGuardRefused(
				() => tracker.checkGuards('originA::ai.extract', guards, { now: clock.now() }),
				'graft_rate_limited',
			);

			// Still inside first call's 60_000 ms window at +59_999 ms from t0.
			clock.set(300_000 + 59_999);
			assertGuardRefused(
				() => tracker.checkGuards('originA::ai.extract', guards, { now: clock.now() }),
				'graft_rate_limited',
			);

			// Allowed once the oldest timestamp expires at t0 + 60_000 ms.
			clock.set(300_000 + 60_000);
			assertGuardAllowed(tracker.checkGuards('originA::ai.extract', guards, { now: clock.now() }));
		});

		it('T2-CORE-G5: refuses concurrency overflow with graft_concurrency_limit and floors over-releases at 0', () => {
			const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
			const tracker = createGuardTracker();

			// Over-releasing before or beyond acquisitions must never make the counter negative.
			tracker.releaseConcurrency('env:remote');
			tracker.releaseConcurrency('env:remote');

			assertGuardAllowed(tracker.acquireConcurrency('env:remote', 2));
			assertGuardAllowed(tracker.acquireConcurrency('env:remote', 2));
			assertGuardRefused(() => tracker.acquireConcurrency('env:remote', 2), 'graft_concurrency_limit');

			tracker.releaseConcurrency('env:remote');
			tracker.releaseConcurrency('env:remote');
			tracker.releaseConcurrency('env:remote');
			tracker.releaseConcurrency('env:remote');

			// After over-releasing, maxConcurrency=2 still refuses the 3rd concurrent slot.
			assertGuardAllowed(tracker.acquireConcurrency('env:remote', 2));
			assertGuardAllowed(tracker.acquireConcurrency('env:remote', 2));
			assertGuardRefused(() => tracker.acquireConcurrency('env:remote', 2), 'graft_concurrency_limit');
		});

		it('T2-CORE-G6: enforceCeilings aborts stalled execution promptly with graft_timeout and signals AbortSignal', async () => {
			const enforceCeilings = requireCoreExport<EnforceCeilingsFn>('enforceCeilings');
			let timer: ReturnType<typeof setTimeout> | undefined;
			let receivedSignal: AbortSignal | undefined;
			let abortListenerFired = false;
			const startedAt = Date.now();

			try {
				await expectCeilingRefused(
					enforceCeilings(
						(signal) =>
							new Promise((resolve) => {
								receivedSignal = signal;
								signal?.addEventListener('abort', () => {
									abortListenerFired = true;
								});
								timer = setTimeout(() => resolve({ late: true }), 5_000);
							}),
						{ timeoutMs: 40 },
					),
					'graft_timeout',
				);
				const elapsedMs = Date.now() - startedAt;
				expect(elapsedMs, `Expected prompt timeout cutoff well under 2000ms, got ${elapsedMs}ms`).toBeLessThan(2_000);
				if (receivedSignal !== undefined) {
					expect(receivedSignal.aborted).toBe(true);
					expect(abortListenerFired).toBe(true);
				}
			} finally {
				if (timer) {
					clearTimeout(timer);
				}
			}
		});

		it('T2-CORE-G7: enforceCeilings enforces exact UTF-8 maxOutputBytes boundary (1024 allowed vs 1025 refused) on multi-byte strings', async () => {
			const enforceCeilings = requireCoreExport<EnforceCeilingsFn>('enforceCeilings');

			// JSON.stringify({ s: ... }) has 8 ASCII wrapper bytes: `{"s":""}` -> 1024 - 8 = 1016 bytes.
			// Each 'é' is 2 UTF-8 bytes (508 chars = 1016 UTF-8 bytes, while .length is only 508).
			const exactPayload = { s: 'é'.repeat(508) };
			expect(Buffer.byteLength(JSON.stringify(exactPayload), 'utf8')).toBe(1024);

			const allowed = await enforceCeilings(async () => exactPayload, { maxOutputBytes: 1024 });
			expect(allowed).toEqual(exactPayload);

			const overByOne = { s: 'é'.repeat(508) + 'x' };
			expect(Buffer.byteLength(JSON.stringify(overByOne), 'utf8')).toBe(1025);

			await expectCeilingRefused(
				enforceCeilings(async () => overByOne, { maxOutputBytes: 1024 }),
				'graft_output_too_large',
			);
		});

		it('T2-CORE-G8: surface.schema.json rejects malformed Capability.guards values and unknown guard keys', () => {
			const { validate } = loadSchema('surface');
			// Positive control: a well-formed guarded surface must pass the schema first.
			const validControl = makeAcceptanceSurface();
			expect(validate(validControl), JSON.stringify(validate.errors)).toBe(true);

			const invalidGuardVariants: Array<Record<string, unknown>> = [
				{ cooldownMs: -1 },
				{ rateLimit: { maxCalls: 0, windowMs: 60_000 } },
				{ rateLimit: { maxCalls: 5, windowMs: 0 } },
				{ timeoutMs: 0 },
				{ maxOutputBytes: 0 },
				{ maxConcurrency: 0 },
				{ userActivation: 'yes' },
				{ previewable: 'no' },
				{ unknownGuardFlag: true },
			];

			for (const badGuards of invalidGuardVariants) {
				const s = makeAcceptanceSurface();
				(s.capabilities['items.list'] as unknown as Record<string, unknown>).guards = badGuards;
				expect(validate(s), `Expected schema rejection for guards=${JSON.stringify(badGuards)}`).toBe(false);
			}
		});

		it('T2-CORE-G9: checkGuards refuses previewable: false in preview mode with graft_preview_not_allowed without burning cooldown or rate-limit quota', () => {
			const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
			const clock = createTestClock(400_000);
			const tracker = createGuardTracker({ now: clock.now });
			const nonPreviewableGuards = {
				previewable: false,
				userActivation: true,
				cooldownMs: 5_000,
				rateLimit: { maxCalls: 1, windowMs: 60_000 },
			};

			// Preview mode must fail closed with graft_preview_not_allowed even when userActivated is true.
			assertGuardRefused(
				() =>
					tracker.checkGuards('originA::ai.classify', nonPreviewableGuards, {
						now: clock.now(),
						userActivated: true,
						preview: true,
						isPreview: true,
						readOnly: true,
					}),
				'graft_preview_not_allowed',
			);

			// Refusal in preview mode must NOT burn cooldown or rateLimit quota: immediate non-preview call succeeds.
			assertGuardAllowed(
				tracker.checkGuards('originA::ai.classify', nonPreviewableGuards, {
					now: clock.now(),
					userActivated: true,
					preview: false,
					isPreview: false,
					readOnly: false,
				}),
			);

			// Positive controls: previewable: true and omitted previewable both succeed in preview mode.
			assertGuardAllowed(
				tracker.checkGuards(
					'originA::items.list',
					{ previewable: true, cooldownMs: 1_000 },
					{ now: clock.now(), userActivated: true, preview: true, isPreview: true, readOnly: true },
				),
			);
			assertGuardAllowed(
				tracker.checkGuards(
					'originA::telemetry.read',
					{ cooldownMs: 1_000 },
					{ now: clock.now(), userActivated: true, preview: true, isPreview: true, readOnly: true },
				),
			);
		});

		it('T2-CORE-G10: validateBuild rejects triggers targeting a guards.userActivation: true capability in both trigger.call and trigger.targets.call', async () => {
			const minimalFormat = makeMinimalUiFormat('chrome');
			const base = makeAcceptanceSurface();
			// Deliberately include ai.classify in surface.triggers.capabilities so baseline 520f4fd
			// allows it and fails loudly, while M2's validateBuild refuses userActivation capabilities in triggers.
			const surfaceWithTriggers: ExtendedSurface = {
				...base,
				triggers: {
					minInterval: 900,
					maxPerRun: 5,
					capabilities: ['items.list', 'items.update', 'ai.classify'],
					events: {
						'items.created': {
							title: 'Item created',
							provides: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
						},
					},
				},
			};
			const surfaceHash = await core.hashSurface(surfaceWithTriggers as Surface);

			const buildTriggerDraft = (triggers: Build['triggers']): Build => {
				const draft: Build = {
					graft: 1,
					spec: { id: 'trigger-guard-check', hash: `sha256:${'1'.repeat(64)}` },
					surface: { host: 'chrome', hostVersion: '1.0.0', hash: surfaceHash },
					mount: { slot: 'side-panel', title: 'Trigger guard check' },
					ui: { protocol: 'a2ui/v1.0', catalogId: 'graft:browser', components: [] } as unknown as Build['ui'],
					events: {},
					data: {},
					triggers,
					checks: [],
					refs: { slot: 'side-panel', capabilities: [], scopes: [], catalog: {} },
					provenance: { compiler: 'acceptance-test', strategy: 'handwritten' },
				};
				draft.refs = core.extractRefs(draft, surfaceWithTriggers as Surface, minimalFormat);
				return draft;
			};

			// Positive control: trigger using non-activation-gated items.list + items.update validates cleanly.
			const validTriggerBuild = buildTriggerDraft({
				'sync-items': {
					schedule: { every: '1h' },
					targets: { call: 'items.list', input: {} },
					call: 'items.update',
					input: { id: { $target: 'id' }, status: 'done' },
				},
			});
			const controlResult = await core.validateBuild(validTriggerBuild, surfaceWithTriggers as Surface, { format: minimalFormat });
			expect(controlResult.ok, JSON.stringify(controlResult.diagnostics)).toBe(true);

			// Attack 1: trigger.call targets activation-gated ai.classify -> MUST be rejected.
			const callActivatedBuild = buildTriggerDraft({
				'auto-classify': {
					event: 'items.created',
					call: 'ai.classify',
					input: { text: 'Auto classify', labels: ['work', 'personal'] },
				},
			});
			const callValidation = await core.validateBuild(callActivatedBuild, surfaceWithTriggers as Surface, { format: minimalFormat });
			expect(callValidation.ok, 'Expected validateBuild to reject trigger.call targeting userActivation: true capability').toBe(false);
			expect(callValidation.diagnostics.some((d) => d.severity === 'error')).toBe(true);

			// Attack 2: trigger.targets.call targets activation-gated ai.classify -> MUST be rejected.
			const targetsActivatedBuild = buildTriggerDraft({
				'target-classify': {
					schedule: { every: '1h' },
					targets: { call: 'ai.classify', input: { text: 'Scan', labels: ['work', 'personal'] } },
					call: 'items.update',
					input: { id: 'item-1', status: 'done' },
				},
			});
			const targetsValidation = await core.validateBuild(targetsActivatedBuild, surfaceWithTriggers as Surface, { format: minimalFormat });
			expect(targetsValidation.ok, 'Expected validateBuild to reject trigger.targets.call targeting userActivation: true capability').toBe(false);
			expect(targetsValidation.diagnostics.some((d) => d.severity === 'error')).toBe(true);
		});
	});

	describe('[@tier2] Contract 4 — Bridge Security, Caps & Verifier Strictness', () => {
		it('T2-CORE-B1: graft-bridge/1.0 blocks __proto__, constructor, and prototype smuggling in $input, $pick, and runtime open-schema inputs without polluting Object.prototype', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });

			// Separate Build 1: $input path smuggling MUST fail independently (kills input-only mutants).
			const protoInputBuild = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					smuggleProto: {
						description: 'Attempts to traverse __proto__ via $input.',
						input: { type: 'object', properties: { key: { type: 'string' } }, additionalProperties: false },
						output: { type: 'object', properties: { leaked: { type: 'string' } }, additionalProperties: false },
						calls: [{ as: 'listed', call: 'items.list', input: {} }],
						return: {
							leaked: { $input: '__proto__.polluted' },
						},
					},
				},
				checks: [],
			});
			const protoInputValidation = await core.validateBuild(protoInputBuild, surface, {
				format,
				spec: { spec, hash: protoInputBuild.spec.hash },
			});
			expect(protoInputValidation.ok, 'Expected $input "__proto__.polluted" build to be rejected independently').toBe(false);

			// Separate Builds 2a–2c: $pick MUST reject each prototype key independently.
			for (const protoKey of ['__proto__', 'constructor', 'prototype'] as const) {
				const protoPickBuild = await makeBridgeBuild({
					surface,
					spec,
					specSource: source,
					format,
					methods: {
						smugglePick: {
							description: `Attempts to pick forbidden key "${protoKey}" from call output.`,
							input: { type: 'object', properties: {}, additionalProperties: false },
							output: { type: 'object', properties: {}, additionalProperties: false },
							calls: [{ as: 'listed', call: 'items.list', input: {} }],
							return: { $pick: [{ $call: 'listed.items.0' }, [protoKey]] },
						},
					},
					checks: [],
				});
				const protoPickValidation = await core.validateBuild(protoPickBuild, surface, {
					format,
					spec: { spec, hash: protoPickBuild.spec.hash },
				});
				expect(protoPickValidation.ok, `Expected $pick ["${protoKey}"] build to be rejected independently`).toBe(false);
			}

			// Runtime check with an OPEN input schema (`additionalProperties: true`) + real items.list call
			// so runtime prototype-key blocking is proven independently of JSON Schema `additionalProperties: false`.
			const openEchoBuild = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					openEcho: {
						description: 'Open-schema method calling items.list and echoing a benign label.',
						input: {
							type: 'object',
							properties: { label: { type: 'string' } },
							additionalProperties: true,
						},
						output: {
							type: 'object',
							properties: { label: { type: 'string' }, count: { type: 'integer' } },
							required: ['label', 'count'],
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: {} }],
						return: {
							label: { $coalesce: [{ $input: 'label' }, 'none'] },
							count: { $count: { $call: 'listed.items' } },
						},
					},
				},
				checks: [],
			});

			let callCount = 0;
			const positive = await invokeBridgeMethod(format, openEchoBuild, 'openEcho', { label: 'clean', extra: { safe: true } }, {
				async call() {
					callCount += 1;
					return { items: [{ id: '1', title: 'Alpha' }] };
				},
			});
			expect(positive).toEqual({ label: 'clean', count: 1 });
			expect(callCount).toBe(1);

			// Top-level and nested prototype-key payloads MUST reject independently BEFORE calling items.list (0 calls).
			const hostilePayloads = [
				JSON.parse('{"__proto__":{"polluted":"yes"},"label":"ok"}') as Record<string, unknown>,
				JSON.parse('{"constructor":{"x":1},"label":"ok"}') as Record<string, unknown>,
				JSON.parse('{"nested":{"prototype":{"polluted":"nested"}},"label":"ok"}') as Record<string, unknown>,
				JSON.parse('{"nested":{"__proto__":{"polluted":"nested"}},"label":"ok"}') as Record<string, unknown>,
			];
			for (const hostileInput of hostilePayloads) {
				callCount = 0;
				await expect(
					invokeBridgeMethod(format, openEchoBuild, 'openEcho', hostileInput, {
						async call() {
							callCount += 1;
							return { items: [] };
						},
					}),
				).rejects.toThrow();
				expect(callCount).toBe(0);
			}
			expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		});

		it('T2-CORE-B2: graft-bridge/1.0 enforces array cap <= 500 (accepts 500 items, refuses 501 items)', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					mapItems: {
						description: 'Counts and extracts ids from up to 500 items.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: { count: { type: 'integer' }, ids: { type: 'array', items: { type: 'string' } } },
							required: ['count', 'ids'],
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: {} }],
						return: {
							count: { $count: { $call: 'listed.items' } },
							ids: { $map: [{ $call: 'listed.items' }, { $item: 'id' }] },
						},
					},
				},
				checks: [],
			});

			const makeItems = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `id-${i}`, title: `T-${i}`, active: true }));

			const ok500 = await invokeBridgeMethod(format, build, 'mapItems', {}, {
				async call() {
					return { items: makeItems(500) };
				},
			});
			expect(ok500).toMatchObject({ count: 500 });

			await expect(
				invokeBridgeMethod(format, build, 'mapItems', {}, {
					async call() {
						return { items: makeItems(501) };
					},
				}),
			).rejects.toThrow();
		});

		it('T2-CORE-B3: rejects unknown executable operators ($eval, $fn, $js) in both schema and format validation', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });
			const { validate } = loadSchema('build');

			for (const badExpr of [{ $eval: 'process.exit(1)' }, { $fn: '() => 1' }, { $js: 'globalThis' }]) {
				const build = await makeBridgeBuild({
					surface,
					spec,
					specSource: source,
					format,
					methods: {
						badOp: {
							description: 'Attempts to use forbidden executable expression operator.',
							input: { type: 'object', properties: {}, additionalProperties: false },
							output: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
							calls: [],
							return: { value: badExpr },
						},
					},
					checks: [],
				});

				const schemaOk = validate(build);
				const buildValidation = await core.validateBuild(build, surface, { format, spec: { spec, hash: build.spec.hash } });
				expect(schemaOk, `Expected schema rejection for operator ${JSON.stringify(badExpr)}`).toBe(false);
				expect(buildValidation.ok, `Expected build validation rejection for operator ${JSON.stringify(badExpr)}`).toBe(false);
			}
		});

		it('T2-CORE-B4: fails closed on undeclared capability/scope and when output violates closed output schema', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });

			const undeclaredBuild = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					unlistedCap: {
						description: 'References an undeclared capability.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
						calls: [{ as: 'x', call: 'shell.exec', input: {} }],
						return: { ok: true },
					},
				},
				checks: [],
			});
			expect((await core.validateBuild(undeclaredBuild, surface, { format, spec: { spec, hash: undeclaredBuild.spec.hash } })).ok).toBe(false);

			const ungrantedScopeBuild = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					needsWrite: {
						description: 'Uses items.update without items:write permission in spec.',
						input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
						output: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
						calls: [{ as: 'w', call: 'items.update', input: { id: { $input: 'id' }, status: 'done' } }],
						return: { id: { $call: 'w.id' } },
					},
				},
				checks: [],
			});
			expect((await core.validateBuild(ungrantedScopeBuild, surface, { format, spec: { spec, hash: ungrantedScopeBuild.spec.hash } })).ok).toBe(false);

			const leakingOutputBuild = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					strictOut: {
						description: 'Attempts to emit an undeclared secret key beyond output schema.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: { id: { type: 'string' } },
							required: ['id'],
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: {} }],
						return: { id: { $call: 'listed.items.0.id' }, secret: { $call: 'listed.items.0.apiKey' } },
					},
				},
				checks: [],
			});
			// ADR 0026 §1 step 6: invokeBridge projects (stripping undeclared keys) before validating against output schema.
			const projected = (await invokeBridgeMethod(format, leakingOutputBuild, 'strictOut', {}, {
				async call() {
					return { items: [{ id: '1', title: 'X', apiKey: 'sk-leak' }] };
				},
			})) as Record<string, unknown>;
			expect(projected).toEqual({ id: '1' });
			expect('secret' in projected).toBe(false);

			await expect(
				invokeBridgeMethod(format, leakingOutputBuild, 'strictOut', {}, {
					async call() {
						return { items: [{ id: 123, title: 'X', apiKey: 'sk-leak' }] };
					},
				}),
			).rejects.toMatchObject({ code: 'graft_invalid_output' });
		});

		it('T2-CORE-B5: rejects closed input schema violation BEFORE calling any capability (0 sandbox calls)', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					strictInput: {
						description: 'Requires an integer limit in 1..10.',
						input: {
							type: 'object',
							properties: { limit: { type: 'integer', minimum: 1, maximum: 10 } },
							required: ['limit'],
							additionalProperties: false,
						},
						output: {
							type: 'object',
							properties: { count: { type: 'integer' } },
							required: ['count'],
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: { limit: { $input: 'limit' } } }],
						return: { count: { $count: { $call: 'listed.items' } } },
					},
				},
				checks: [],
			});

			let callCount = 0;
			await expect(
				invokeBridgeMethod(format, build, 'strictInput', { limit: 999, extra: 'forbidden' }, {
					async call() {
						callCount += 1;
						return { items: [] };
					},
				}),
			).rejects.toThrow();
			expect(callCount).toBe(0);
		});

		it('T2-CORE-B6: verifyBuild passes matching invokeRefused control and fails on leaked keys, unrefused invoke, and mismatched refusal code', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({
				surface,
				permissions: ['items:read', 'ai:read'],
				criteria: [
					{ id: 'refused-control', text: 'Positive control: refuses unactivated call with matching code' },
					{ id: 'leaks-key', text: 'Must exclude nested email key' },
					{ id: 'must-refuse', text: 'Must refuse unactivated call' },
					{ id: 'exact-code', text: 'Must refuse with exact code' },
				],
			});
			const checks: Check[] = [
				{
					criterion: 'refused-control',
					view_as: 'you',
					steps: [{ invoke: 'gatedMethod', input: { text: 'hi' }, userActivation: false }] as unknown as Check['steps'],
					expect: [{ invokeRefused: 'gatedMethod', code: 'graft_user_activation_required' }],
				},
				{
					criterion: 'leaks-key',
					fixtures: { items: [{ id: '1', title: 'T', email: 'leaked@example.test' }] },
					view_as: 'you',
					steps: [{ invoke: 'leakyMethod', input: {} }] as unknown as Check['steps'],
					expect: [{ returnedExcludesKeys: ['email'] }],
				},
				{
					criterion: 'must-refuse',
					view_as: 'you',
					steps: [{ invoke: 'alwaysOk', input: {} }] as unknown as Check['steps'],
					expect: [{ invokeRefused: 'alwaysOk' }],
				},
				{
					criterion: 'exact-code',
					view_as: 'you',
					steps: [{ invoke: 'gatedMethod', input: { text: 'hi' }, userActivation: false }] as unknown as Check['steps'],
					expect: [{ invokeRefused: 'gatedMethod', code: 'graft_cooldown' }],
				},
			];

			// Every expectation MUST be well-formed per expectationProblem() so checks cannot fail vacuously on bad syntax.
			for (const check of checks) {
				for (const exp of check.expect) {
					expect(core.expectationProblem(exp), `Malformed expectation ${JSON.stringify(exp)}`).toBeUndefined();
				}
			}

			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					leakyMethod: {
						description: 'Deliberately leaks nested email key.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: {
								nested: {
									type: 'object',
									properties: { email: { type: 'string' } },
									additionalProperties: false,
								},
							},
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: {} }],
						return: { nested: { email: { $call: 'listed.items.0.email' } } },
					},
					alwaysOk: {
						description: 'Always succeeds with ok: true.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
						calls: [],
						return: { ok: true },
					},
					gatedMethod: {
						description: 'Calls activation-gated ai.classify capability.',
						input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
						output: { type: 'object', properties: { label: { type: 'string' } }, additionalProperties: false },
						calls: [{ as: 'c', call: 'ai.classify', input: { text: { $input: 'text' }, labels: ['a', 'b'] } }],
						return: { label: { $call: 'c.label' } },
					},
				},
				checks,
			});

			const { sandbox } = createMockSandbox({
				'items.list': (_input, fixtures) => ({ items: fixtures.items ?? [] }),
				'ai.classify': () => ({ label: 'a', reason: 'ok' }),
			});
			const verification = await core.verifyBuild({
				build,
				spec,
				surface,
				sandbox,
				format,
				createCan: core.createCan,
			});

			expect(verification.passed).toBe(false);
			expect(verification.results).toHaveLength(4);
			expect(verification.results[0]?.passed, JSON.stringify(verification.results[0])).toBe(true);
			expect(verification.results[1]?.passed, JSON.stringify(verification.results[1])).toBe(false);
			expect(verification.results[2]?.passed, JSON.stringify(verification.results[2])).toBe(false);
			expect(verification.results[3]?.passed, JSON.stringify(verification.results[3])).toBe(false);
		});

		it('T2-CORE-B7: build.schema.json rejects malformed graft-bridge/1.0 envelopes and unknown top-level fields', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });
			const validBuild = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					ping: {
						description: 'Simple ping method.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
						calls: [],
						return: { ok: true },
					},
				},
				checks: [],
			});

			const { validate } = loadSchema('build');
			expect(validate(validBuild), JSON.stringify(validate.errors)).toBe(true);

			// Unknown top-level property must fail.
			expect(validate({ ...validBuild, injectedScript: 'alert(1)' })).toBe(false);
			// Missing catalogId must fail.
			expect(validate({ ...validBuild, ui: { protocol: 'graft-bridge/1.0', methods: {} } })).toBe(false);
			// Non-object methods or missing methods on graft-bridge/1.0 must fail validation.
			const missingMethods = {
				...validBuild,
				ui: { protocol: 'graft-bridge/1.0', catalogId: 'graft:bridge' },
			};
			const missingValidation = await core.validateBuild(missingMethods as typeof validBuild, surface, {
				format,
				spec: { spec, hash: validBuild.spec.hash },
			});
			expect(validate(missingMethods), 'Expected schema rejection for missing methods').toBe(false);
			expect(missingValidation.ok, 'Expected build validation rejection for missing methods').toBe(false);
		});
	});

	describe('[@tier2] Contract 5 — Environment, Ed25519, Boundary & Voicebox Refusals', () => {
		it('T2-CORE-E1: surface.schema.json and validateSurface reject invalid Surface.environment kinds, ceilings, and isolation enums', async () => {
			const { validate } = loadSchema('surface');
			// Positive control: a well-formed environment surface must pass both schema and validateSurface first.
			const validControl = makeAcceptanceSurface({
				environment: {
					kind: 'fence',
					isolation: { network: 'none', filesystem: 'scoped' },
					ceilings: { timeoutMs: 5_000, maxOutputBytes: 16_384, maxConcurrency: 2 },
				},
			});
			expect(validate(validControl), JSON.stringify(validate.errors)).toBe(true);
			expect((await core.validateSurface(validControl as Surface)).ok).toBe(true);

			const badEnvs: Array<Record<string, unknown>> = [
				{ kind: 'docker-root', ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1 } },
				{ kind: 'fence', ceilings: { timeoutMs: 0, maxOutputBytes: 1024, maxConcurrency: 1 } },
				{ kind: 'fence', ceilings: { timeoutMs: 1000, maxOutputBytes: -5, maxConcurrency: 1 } },
				{ kind: 'fence', ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 0 } },
				{ kind: 'remote' },
				{
					kind: 'fence',
					isolation: { network: 'open-proxy', filesystem: 'none' },
					ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1 },
				},
				{
					kind: 'fence',
					isolation: { network: 'none', filesystem: 'host-rw' },
					ceilings: { timeoutMs: 1000, maxOutputBytes: 1024, maxConcurrency: 1 },
				},
			];

			for (const badEnv of badEnvs) {
				const s = makeAcceptanceSurface();
				(s as unknown as Record<string, unknown>).environment = badEnv;
				expect(validate(s), `Expected schema rejection for environment=${JSON.stringify(badEnv)}`).toBe(false);
				const validated = await core.validateSurface(s as Surface);
				expect(validated.ok).toBe(false);
			}
		});

		it('T2-CORE-E2: verifyChallengeSignature returns false on tampered signature, tampered payload, and wrong public key', async () => {
			const { buildChallengePayload, sign, verify } = await resolveChallengeSigners();

			const keyA = await generateTestEd25519KeyPair();
			const keyB = await generateTestEd25519KeyPair();
			const payload = buildChallengePayload({
				nonce: 'nonce-tamper-check',
				origin: 'http://127.0.0.1:4499',
				surfaceHash: 'sha256:' + 'b'.repeat(64),
			});
			const alteredPayload = buildChallengePayload({
				nonce: 'nonce-tamper-check-MODIFIED',
				origin: 'http://127.0.0.1:4499',
				surfaceHash: 'sha256:' + 'b'.repeat(64),
			});

			const sig = await sign(payload, keyA.privateKey);
			// Positive control: authentic signature verifies cleanly.
			expect(await verify(payload, sig, keyA.publicKeySpkiBase64, keyA.publicKey)).toBe(true);

			const tamperedSig = tamperSignature(sig);
			expect(await verify(payload, tamperedSig, keyA.publicKeySpkiBase64, keyA.publicKey)).toBe(false);
			expect(await verify(alteredPayload, sig, keyA.publicKeySpkiBase64, keyA.publicKey)).toBe(false);
			expect(await verify(payload, sig, keyB.publicKeySpkiBase64, keyB.publicKey)).toBe(false);
		});

		it('T2-CORE-E3: BoundaryReport admission refuses not-earned, unmeasured, and L1 when minBoundary is L1.5', async () => {
			const validateBoundary = await resolveBoundaryValidator();

			await assertValidatorRefused(
				() => validateBoundary(makeBoundaryReport({ level: 'not-earned' }), 'L1'),
				'boundary-not-earned',
			);
			await assertValidatorRefused(
				() => validateBoundary(makeBoundaryReport({ level: 'unmeasured' }), 'L1'),
				'boundary-unmeasured',
			);
			await assertValidatorRefused(
				() => validateBoundary(makeBoundaryReport({ level: 'L1' }), 'L1.5'),
				'boundary-not-earned',
			);
		});

		it('T2-CORE-E4: voicebox-transport/1 refuses dotfiles (.env, .bashrc, .git/config, subdir/.secret) with dotfile-refused', async () => {
			const validateVoicebox = resolveVoiceboxValidator();
			for (const dotPath of ['.env', '.bashrc', '.git/config', 'subdir/.secret']) {
				const bundle = makeVoiceboxBundle([
					{ path: 'safe.txt', content: 'ok' },
					{ path: dotPath, content: 'SECRET=1' },
				]);
				await assertValidatorRefused(() => validateVoicebox(bundle), 'dotfile-refused');
			}
		});

		it('T2-CORE-E5: voicebox-transport/1 refuses path traversal (../etc/passwd, a/../../escape) with outside-root', async () => {
			const validateVoicebox = resolveVoiceboxValidator();
			for (const escapePath of ['../etc/passwd', 'a/../../escape']) {
				const bundle = makeVoiceboxBundle([{ path: escapePath, content: 'root:x:0:0' }]);
				await assertValidatorRefused(() => validateVoicebox(bundle), 'outside-root');
			}
		});

		it('T2-CORE-E6: voicebox-transport/1 refuses absolute, backslash, NUL, Windows drive, and empty paths with invalid-transport-path', async () => {
			const validateVoicebox = resolveVoiceboxValidator();
			for (const badPath of ['/etc/passwd', 'foo\\bar', 'file\0.txt', 'C:/Windows/win.ini', '']) {
				const bundle = makeVoiceboxBundle([{ path: badPath, content: 'bad' }]);
				await assertValidatorRefused(() => validateVoicebox(bundle), 'invalid-transport-path');
			}
		});

		it('T2-CORE-E7: voicebox-transport/1 refuses tampered content or mismatched digest with sha256-mismatch', async () => {
			const validateVoicebox = resolveVoiceboxValidator();
			const bundle = makeVoiceboxBundle([{ path: 'src/app.txt', content: 'original content' }]);
			bundle.files[0]!.content = 'tampered content';

			await assertValidatorRefused(() => validateVoicebox(bundle), 'sha256-mismatch');
		});

		it('T2-CORE-E8: voicebox-transport/1 refuses 101 files with too-many-files', async () => {
			const validateVoicebox = resolveVoiceboxValidator();
			const bundle = makeVoiceboxBundle(
				Array.from({ length: 101 }, (_, i) => ({
					path: `batch/file-${String(i).padStart(3, '0')}.txt`,
					content: `line-${i}`,
				})),
			);

			await assertValidatorRefused(() => validateVoicebox(bundle), 'too-many-files');
		});

		it('T2-CORE-E9: voicebox-transport/1 refuses bundles exceeding total 4 MiB byte cap by 1 byte with a structured refusal code', async () => {
			const validateVoicebox = resolveVoiceboxValidator();
			const FOUR_MIB = 4 * 1024 * 1024;
			const oversized = makeVoiceboxBundle([
				{ path: 'part-1.txt', content: 'a'.repeat(FOUR_MIB / 2) },
				{ path: 'part-2.txt', content: 'b'.repeat(FOUR_MIB / 2 + 1) },
			]);
			expect(oversized.files.reduce((sum, f) => sum + f.bytes, 0)).toBe(FOUR_MIB + 1);

			await assertValidatorRefused(() => validateVoicebox(oversized));
		});
	});
});
