import { describe, expect, it } from 'vitest';
import * as core from '../../src/index.ts';
import type { Check, Surface, UiFormat } from '../../src/index.ts';
import {
	assertGuardAllowed,
	assertValidatorPassed,
	assertValidatorRefused,
	createMockSandbox,
	createTestClock,
	generateTestEd25519KeyPair,
	invokeBridgeMethod,
	loadSchema,
	makeAcceptanceSurface,
	makeBoundaryReport,
	makeBridgeBuild,
	makeBridgeSpec,
	makeVoiceboxBundle,
	requireCoreExport,
	requireRuntimeExport,
	resolveBoundaryValidator,
	resolveBridgeFormat,
	resolveChallengeSigners,
	resolveVoiceboxValidator,
	type BoundaryLevel,
	type CreateGuardTrackerFn,
	type EnforceCeilingsFn,
	type EnvironmentKind,
	type ExtendedSurface,
} from './helpers.ts';

/**
 * Tier 1 Core Contract Acceptance Suite (18 tests).
 *
 * Covers happy-path behavior for frozen Interface Contracts 1 (Guards & Ceilings),
 * 4 (BuildFormat & graft-bridge/1.0), and 5 (Surface.environment, Ed25519 identity,
 * sandbox-probe/1 BoundaryReport, and voicebox-transport/1 bundles).
 */

describe('[@tier1] Core Contract Acceptance', () => {
	describe('[@tier1] Contract 1 — Capability Guards & Ceilings', () => {
		it('T1-CORE-G1: Capability.guards validates against surface.schema.json, validateSurface, and affects hashSurface', async () => {
			const { validate } = loadSchema('surface');
			const baseSurface = makeAcceptanceSurface();
			const guardedSurface = makeAcceptanceSurface({
				capabilities: {
					...baseSurface.capabilities,
					'items.update': {
						...baseSurface.capabilities['items.update']!,
						guards: {
							cooldownMs: 1000,
							rateLimit: { maxCalls: 10, windowMs: 60_000 },
							userActivation: true,
							previewable: false,
							timeoutMs: 5000,
							maxOutputBytes: 4096,
							maxConcurrency: 2,
						},
					},
				},
			});

			expect(validate(guardedSurface), JSON.stringify(validate.errors)).toBe(true);
			const validated = await core.validateSurface(guardedSurface);
			expect(validated.ok, JSON.stringify(validated.diagnostics)).toBe(true);
			expect(validated.hash).toMatch(/^sha256:[0-9a-f]{64}$/);

			const baseHash = await core.hashSurface(baseSurface);
			const guardedHash = await core.hashSurface(guardedSurface);
			expect(guardedHash).not.toBe(baseHash);

			const tighterGuardsSurface: ExtendedSurface = {
				...guardedSurface,
				capabilities: {
					...guardedSurface.capabilities,
					'items.update': {
						...guardedSurface.capabilities['items.update']!,
						guards: {
							...guardedSurface.capabilities['items.update']!.guards,
							cooldownMs: 2500,
						},
					},
				},
			};
			expect(await core.hashSurface(tighterGuardsSurface)).not.toBe(guardedHash);
		});

		it('T1-CORE-G2: createGuardTracker is exported from both core and runtime, allows after cooldownMs, and isolates keys', () => {
			const coreFactory = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
			const runtimeFactory = requireRuntimeExport<CreateGuardTrackerFn>('createGuardTracker');

			for (const factory of [coreFactory, runtimeFactory]) {
				const clock = createTestClock(10_000);
				const tracker = factory({ now: clock.now });
				const guards = { cooldownMs: 500 };

				assertGuardAllowed(tracker.checkGuards('originA::cust1::notify', guards, { now: clock.now(), userActivated: true }));
				// Distinct key is unaffected by originA's active cooldown.
				assertGuardAllowed(tracker.checkGuards('originB::cust1::notify', guards, { now: clock.now(), userActivated: true }));

				clock.advance(500);
				assertGuardAllowed(tracker.checkGuards('originA::cust1::notify', guards, { now: clock.now(), userActivated: true }));
			}
		});

		it('T1-CORE-G3: createGuardTracker allows up to rateLimit.maxCalls inside window and resets after windowMs rollover', () => {
			const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
			const clock = createTestClock(50_000);
			const tracker = createGuardTracker({ now: clock.now });
			const guards = { rateLimit: { maxCalls: 2, windowMs: 10_000 } };

			assertGuardAllowed(tracker.checkGuards('originA::ai.classify', guards, { now: clock.now() }));
			clock.advance(1_000);
			assertGuardAllowed(tracker.checkGuards('originA::ai.classify', guards, { now: clock.now() }));

			// Advance past the first window so quota rolls over cleanly.
			clock.advance(10_000);
			assertGuardAllowed(tracker.checkGuards('originA::ai.classify', guards, { now: clock.now() }));
			clock.advance(500);
			assertGuardAllowed(tracker.checkGuards('originA::ai.classify', guards, { now: clock.now() }));
		});

		it('T1-CORE-G4: createGuardTracker acquireConcurrency and releaseConcurrency permit work up to maxConcurrency', () => {
			const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
			const tracker = createGuardTracker();

			assertGuardAllowed(tracker.acquireConcurrency('env:fence', 2));
			assertGuardAllowed(tracker.acquireConcurrency('env:fence', 2));

			tracker.releaseConcurrency('env:fence');
			assertGuardAllowed(tracker.acquireConcurrency('env:fence', 2));

			tracker.releaseConcurrency('env:fence');
			tracker.releaseConcurrency('env:fence');
			assertGuardAllowed(tracker.acquireConcurrency('env:fence', 2));
		});

		it('T1-CORE-G5: enforceCeilings is exported from both core and runtime and resolves values within timeoutMs and maxOutputBytes', async () => {
			const coreEnforce = requireCoreExport<EnforceCeilingsFn>('enforceCeilings');
			const runtimeEnforce = requireRuntimeExport<EnforceCeilingsFn>('enforceCeilings');

			for (const enforceCeilings of [coreEnforce, runtimeEnforce]) {
				const value = await enforceCeilings(
					async () => ({ status: 'ok', count: 3, label: 'within-bounds' }),
					{ timeoutMs: 2_000, maxOutputBytes: 1_024 },
				);
				expect(value).toEqual({ status: 'ok', count: 3, label: 'within-bounds' });
			}
		});
	});

	describe('[@tier1] Contract 4 — BuildFormat & graft-bridge/1.0', () => {
		it('T1-CORE-B1: BuildFormat (UiFormat alias) and graft-bridge/1.0 validate against build.schema.json, validateBuild, and extractRefs', async () => {
			const format = resolveBridgeFormat('chrome');
			// Compile-time and runtime check that BuildFormat remains backwards-compatible with UiFormat.
			const asUiFormat: UiFormat = format;
			expect(asUiFormat.name).toBeTruthy();

			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					listTitles: {
						description: 'Returns item ids and titles.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: {
								items: {
									type: 'array',
									items: {
										type: 'object',
										properties: { id: { type: 'string' }, title: { type: 'string' } },
										required: ['id', 'title'],
										additionalProperties: false,
									},
								},
							},
							required: ['items'],
							additionalProperties: false,
						},
						calls: [{ as: 'fetched', call: 'items.list', input: {} }],
						return: {
							items: { $map: [{ $call: 'fetched.items' }, { id: { $item: 'id' }, title: { $item: 'title' } }] },
						},
					},
				},
				checks: [
					{
						criterion: 'redacted-output',
						fixtures: { items: [{ id: '1', title: 'Alpha', email: 'secret@example.com' }] },
						steps: [{ invoke: 'listTitles', input: {} }] as unknown as Check['steps'],
						expect: [{ returnedExcludesKeys: ['email'] }],
					},
				],
			});

			const { validate } = loadSchema('build');
			expect(validate(build), JSON.stringify(validate.errors)).toBe(true);
			expect(format.handles(build)).toBe(true);

			const validation = await core.validateBuild(build, surface, { format, spec: { spec, hash: build.spec.hash } });
			expect(validation.ok, JSON.stringify(validation.diagnostics)).toBe(true);
			expect(build.refs.slot).toBe('page-bridge');
			expect(build.refs.capabilities).toEqual(['items.list']);
			expect(build.refs.scopes).toEqual(['items:read']);
		});

		it('T1-CORE-B2: graft-bridge/1.0 evaluates $input, $call, $pick, and $omit declaratively', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					inspectItem: {
						description: 'Projects a single item via $pick and $omit.',
						input: {
							type: 'object',
							properties: { category: { type: 'string' } },
							required: ['category'],
							additionalProperties: false,
						},
						output: {
							type: 'object',
							properties: {
								picked: {
									type: 'object',
									properties: { id: { type: 'string' }, title: { type: 'string' } },
									required: ['id', 'title'],
									additionalProperties: false,
								},
								omitted: {
									type: 'object',
									properties: { id: { type: 'string' }, title: { type: 'string' }, active: { type: 'boolean' } },
									required: ['id', 'title'],
									additionalProperties: false,
								},
							},
							required: ['picked', 'omitted'],
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: { category: { $input: 'category' } } }],
						return: {
							picked: { $pick: [{ $call: 'listed.items.0' }, ['id', 'title']] },
							omitted: { $omit: [{ $call: 'listed.items.0' }, ['email', 'url', 'apiKey', 'score', 'note']] },
						},
					},
				},
				checks: [],
			});

			const receivedInputs: unknown[] = [];
			const result = await invokeBridgeMethod(format, build, 'inspectItem', { category: 'docs' }, {
				async call(capability, input) {
					expect(capability).toBe('items.list');
					receivedInputs.push(input);
					return {
						items: [
							{
								id: 'i1',
								title: 'Spec Guide',
								score: 95,
								active: true,
								email: 'hidden@example.test',
								url: 'https://private.example/secret?token=1',
								apiKey: 'sk-do-not-leak',
								note: null,
							},
						],
					};
				},
			});

			expect(receivedInputs).toEqual([{ category: 'docs' }]);
			expect(result).toEqual({
				picked: { id: 'i1', title: 'Spec Guide' },
				omitted: { id: 'i1', title: 'Spec Guide', active: true },
			});
		});

		it('T1-CORE-B3: graft-bridge/1.0 evaluates $filter, $map, $item, and $count over array outputs', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['items:read'] });
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					activeSummary: {
						description: 'Filters active items and projects titles and counts.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: {
								total: { type: 'integer' },
								activeCount: { type: 'integer' },
								titles: { type: 'array', items: { type: 'string' } },
							},
							required: ['total', 'activeCount', 'titles'],
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: {} }],
						return: {
							total: { $count: { $call: 'listed.items' } },
							activeCount: {
								$count: { $filter: [{ $call: 'listed.items' }, { $eq: [{ $item: 'active' }, true] }] },
							},
							titles: {
								$map: [
									{ $filter: [{ $call: 'listed.items' }, { $eq: [{ $item: 'active' }, true] }] },
									{ $item: 'title' },
								],
							},
						},
					},
				},
				checks: [],
			});

			const result = await invokeBridgeMethod(format, build, 'activeSummary', {}, {
				async call() {
					return {
						items: [
							{ id: '1', title: 'First', active: true },
							{ id: '2', title: 'Archived', active: false },
							{ id: '3', title: 'Second', active: true },
						],
					};
				},
			});

			expect(result).toEqual({
				total: 3,
				activeCount: 2,
				titles: ['First', 'Second'],
			});
		});

		it('T1-CORE-B4: graft-bridge/1.0 evaluates quantization and redaction operators $bucket, $clamp, $truncate, and $coalesce', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({ surface, permissions: ['telemetry:read'] });
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					quantizedTelemetry: {
						description: 'Quantizes idle duration, clamps load, truncates label, and coalesces note.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: {
								idleBucket: { type: 'string' },
								clampedLoad: { type: 'number' },
								shortLabel: { type: 'string' },
								resolvedNote: { type: 'string' },
							},
							required: ['idleBucket', 'clampedLoad', 'shortLabel', 'resolvedNote'],
							additionalProperties: false,
						},
						calls: [{ as: 'raw', call: 'telemetry.read', input: {} }],
						return: {
							idleBucket: {
								$bucket: [{ $call: 'raw.idleSeconds' }, [60, 300, 900], ['active', '1-5m', '5-15m', '15m+']],
							},
							clampedLoad: { $clamp: [{ $call: 'raw.load' }, 0, 100] },
							shortLabel: { $truncate: [{ $call: 'raw.fallbackLabel' }, 12] },
							resolvedNote: { $coalesce: [{ $call: 'raw.summary' }, { $call: 'raw.fallbackLabel' }, 'none'] },
						},
					},
				},
				checks: [],
			});

			const result = await invokeBridgeMethod(format, build, 'quantizedTelemetry', {}, {
				async call() {
					return {
						idleSeconds: 420,
						load: 185,
						summary: null,
						fallbackLabel: 'steady-focus-session-2026',
						email: 'user@example.test',
						apiKey: 'sk-secret',
						rawPath: '/home/user/.ssh',
					};
				},
			});

			expect(result).toEqual({
				idleBucket: '5-15m',
				clampedLoad: 100,
				shortLabel: 'steady-focus',
				resolvedNote: 'steady-focus-session-2026',
			});
		});

		it('T1-CORE-B5: verifyBuild runs invoke check step and verifies returned and returnedMatches expectations', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({
				surface,
				permissions: ['items:read'],
				criteria: [{ id: 'exact-and-partial', text: 'Returns exact count and matching status' }],
			});
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					countActive: {
						description: 'Counts active items and reports ready status.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: { count: { type: 'integer' }, status: { type: 'string' } },
							required: ['count', 'status'],
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: {} }],
						return: {
							count: { $count: { $filter: [{ $call: 'listed.items' }, { $eq: [{ $item: 'active' }, true] }] } },
							status: 'ready',
						},
					},
				},
				checks: [
					{
						criterion: 'exact-and-partial',
						fixtures: {
							items: [
								{ id: 'a', title: 'A', active: true },
								{ id: 'b', title: 'B', active: false },
							],
						},
						view_as: 'you',
						steps: [{ invoke: 'countActive', input: {} }] as unknown as Check['steps'],
						expect: [
							{ returned: { count: 1, status: 'ready' } },
							{ returnedMatches: { status: 'ready' } },
						],
					},
				],
			});

			const { sandbox } = createMockSandbox({
				'items.list': (_input, fixtures) => ({ items: fixtures.items ?? [] }),
			});
			const verification = await core.verifyBuild({
				build,
				spec,
				surface,
				sandbox,
				format,
				createCan: core.createCan,
			});

			expect(verification.passed, JSON.stringify(verification.results)).toBe(true);
			expect(verification.unchecked).toEqual([]);
		});

		it('T1-CORE-B6: verifyBuild passes returnedExcludesKeys when sensitive keys are redacted from projected output', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({
				surface,
				permissions: ['items:read'],
				criteria: [{ id: 'no-pii', text: 'Excludes email, url, and apiKey from returned data' }],
			});
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					safeList: {
						description: 'Returns only item ids and titles, stripping sensitive fields.',
						input: { type: 'object', properties: {}, additionalProperties: false },
						output: {
							type: 'object',
							properties: {
								items: {
									type: 'array',
									items: {
										type: 'object',
										properties: { id: { type: 'string' }, title: { type: 'string' } },
										required: ['id', 'title'],
										additionalProperties: false,
									},
								},
							},
							required: ['items'],
							additionalProperties: false,
						},
						calls: [{ as: 'listed', call: 'items.list', input: {} }],
						return: {
							items: { $map: [{ $call: 'listed.items' }, { id: { $item: 'id' }, title: { $item: 'title' } }] },
						},
					},
				},
				checks: [
					{
						criterion: 'no-pii',
						fixtures: {
							items: [
								{
									id: 'x1',
									title: 'Public note',
									email: 'private@example.test',
									url: 'https://internal.local/doc',
									apiKey: 'sk-secret-value',
								},
							],
						},
						view_as: 'you',
						steps: [{ invoke: 'safeList', input: {} }] as unknown as Check['steps'],
						expect: [{ returnedExcludesKeys: ['email', 'url', 'apiKey'] }],
					},
				],
			});

			const { sandbox } = createMockSandbox({
				'items.list': (_input, fixtures) => ({ items: fixtures.items ?? [] }),
			});
			const verification = await core.verifyBuild({
				build,
				spec,
				surface,
				sandbox,
				format,
				createCan: core.createCan,
			});

			expect(verification.passed, JSON.stringify(verification.results)).toBe(true);
		});

		it('T1-CORE-B7: verifyBuild passes invokeRefused with code graft_user_activation_required when userActivation is false', async () => {
			const format = resolveBridgeFormat('chrome');
			const surface = makeAcceptanceSurface();
			const { source, spec } = makeBridgeSpec({
				surface,
				permissions: ['ai:read'],
				criteria: [{ id: 'requires-gesture', text: 'Refuses unactivated calls to ai.classify' }],
			});
			const build = await makeBridgeBuild({
				surface,
				spec,
				specSource: source,
				format,
				methods: {
					classifyNote: {
						description: 'Classifies a note using activation-gated ai.classify.',
						input: {
							type: 'object',
							properties: { text: { type: 'string', minLength: 1 } },
							required: ['text'],
							additionalProperties: false,
						},
						output: {
							type: 'object',
							properties: { label: { type: 'string' } },
							required: ['label'],
							additionalProperties: false,
						},
						calls: [
							{
								as: 'classified',
								call: 'ai.classify',
								input: { text: { $input: 'text' }, labels: ['work', 'personal'] },
							},
						],
						return: { label: { $call: 'classified.label' } },
					},
				},
				checks: [
					{
						criterion: 'requires-gesture',
						view_as: 'you',
						steps: [{ invoke: 'classifyNote', input: { text: 'Sprint review notes' }, userActivation: false }] as unknown as Check['steps'],
						expect: [{ invokeRefused: 'classifyNote', code: 'graft_user_activation_required' }],
					},
				],
			});

			const { sandbox, calls } = createMockSandbox({
				'ai.classify': () => ({ label: 'work', reason: 'mentions sprint' }),
			});
			const verification = await core.verifyBuild({
				build,
				spec,
				surface,
				sandbox,
				format,
				createCan: core.createCan,
			});

			expect(verification.passed, JSON.stringify(verification.results)).toBe(true);
			expect(calls).toEqual([]);
		});
	});

	describe('[@tier1] Contract 5 — Surface.environment, Ed25519 Identity, BoundaryReport & Transport Bundles', () => {
		it('T1-CORE-E1: Surface.environment validates all 4 placement kinds and changes hashSurface', async () => {
			const { validate } = loadSchema('surface');
			const keyPair = await generateTestEd25519KeyPair();
			expect(Buffer.from(keyPair.publicKeySpkiBase64, 'base64').byteLength).toBe(44);

			const kinds: EnvironmentKind[] = ['browser', 'fence', 'client-native', 'remote'];
			const hashes = new Set<string>();
			const baseHash = await core.hashSurface(makeAcceptanceSurface());
			hashes.add(baseHash);

			for (const kind of kinds) {
				const s = makeAcceptanceSurface({
					environment: {
						kind,
						...(kind === 'browser' ? {} : { publicKey: keyPair.publicKeySpkiBase64 }),
						isolation: {
							network: kind === 'fence' ? 'none' : kind === 'browser' ? 'same-origin' : 'restricted',
							filesystem: kind === 'client-native' ? 'unrestricted' : kind === 'fence' ? 'scoped' : 'none',
						},
						ceilings: {
							timeoutMs: kind === 'browser' ? 30_000 : 120_000,
							maxOutputBytes: 65_536,
							maxConcurrency: kind === 'browser' ? 4 : 8,
						},
					},
				});
				expect(validate(s), `Schema failed for kind="${kind}": ${JSON.stringify(validate.errors)}`).toBe(true);
				const validated = await core.validateSurface(s as Surface);
				expect(validated.ok, `validateSurface failed for kind="${kind}": ${JSON.stringify(validated.diagnostics)}`).toBe(true);
				const digest = await core.hashSurface(s as Surface);
				expect(hashes.has(digest), `Expected distinct surface hash for kind="${kind}"`).toBe(false);
				hashes.add(digest);
			}
			expect(hashes.size).toBe(5);
		});

		it('T1-CORE-E2: fingerprintPublicKey is deterministic for identical keys and distinct for different Ed25519 keys', async () => {
			const fingerprintPublicKey = requireCoreExport<(publicKey: string) => Promise<string> | string>('fingerprintPublicKey');
			const keyA = await generateTestEd25519KeyPair();
			const keyB = await generateTestEd25519KeyPair();

			const fpA1 = await fingerprintPublicKey(keyA.publicKeySpkiBase64);
			const fpA2 = await fingerprintPublicKey(keyA.publicKeySpkiBase64);
			const fpB = await fingerprintPublicKey(keyB.publicKeySpkiBase64);

			expect(typeof fpA1).toBe('string');
			expect(fpA1.length).toBeGreaterThanOrEqual(32);
			expect(fpA1).toBe(fpA2);
			expect(fpA1).not.toBe(fpB);
		});

		it('T1-CORE-E3: buildChallengePayload, signChallenge, and verifyChallengeSignature round-trip Ed25519 verification', async () => {
			const { buildChallengePayload, sign, verify } = await resolveChallengeSigners();

			const keyPair = await generateTestEd25519KeyPair();
			const payload = buildChallengePayload({
				nonce: 'nonce-acceptance-001',
				origin: 'http://127.0.0.1:4499',
				surfaceHash: 'sha256:' + 'a'.repeat(64),
			});
			expect(payload).toBeTruthy();

			const signature = await sign(payload, keyPair.privateKey);
			expect(signature).toBeTruthy();

			const verified = await verify(payload, signature, keyPair.publicKeySpkiBase64, keyPair.publicKey);
			expect(verified).toBe(true);
		});

		it('T1-CORE-E4: sandbox-probe/1 BoundaryReport validates all 4 levels and enforces minBoundary admission', async () => {
			const validateBoundary = await resolveBoundaryValidator();
			const levels: BoundaryLevel[] = ['unmeasured', 'not-earned', 'L1', 'L1.5'];

			for (const level of levels) {
				const report = makeBoundaryReport({ level });
				if (level === 'L1' || level === 'L1.5') {
					await assertValidatorPassed(validateBoundary(report, 'L1'));
				} else if (level === 'unmeasured') {
					await assertValidatorRefused(() => validateBoundary(report, 'L1'), 'boundary-unmeasured');
				} else {
					await assertValidatorRefused(() => validateBoundary(report, 'L1'), 'boundary-not-earned');
				}
			}

			await assertValidatorPassed(validateBoundary(makeBoundaryReport({ level: 'L1.5' }), 'L1.5'));
		});

		it('T1-CORE-E5: voicebox-transport/1 validates a well-formed 3-file UTF-8 bundle with matching SHA-256 digests', async () => {
			const validateVoicebox = resolveVoiceboxValidator();
			const bundle = makeVoiceboxBundle([
				{ path: 'README.md', content: '# Workspace\nSafe transfer bundle.\n' },
				{ path: 'src/index.ts', content: 'export const answer = 42;\n' },
				{ path: 'data/notes.json', content: JSON.stringify({ title: 'Café notes', ok: true }) },
			]);

			await assertValidatorPassed(validateVoicebox(bundle));
		});

		it('T1-CORE-E6: voicebox-transport/1 accepts exact upper boundary limits of 100 files and exact 4 MiB total bytes', async () => {
			const validateVoicebox = resolveVoiceboxValidator();

			const hundredFiles = makeVoiceboxBundle(
				Array.from({ length: 100 }, (_, i) => ({
					path: `files/item-${String(i).padStart(3, '0')}.txt`,
					content: `entry-${i}\n`,
				})),
			);
			await assertValidatorPassed(validateVoicebox(hundredFiles));

			const FOUR_MIB = 4 * 1024 * 1024;
			const exactFourMib = makeVoiceboxBundle([
				{ path: 'chunk-a.txt', content: 'a'.repeat(FOUR_MIB / 2) },
				{ path: 'chunk-b.txt', content: 'b'.repeat(FOUR_MIB / 2) },
			]);
			expect(exactFourMib.files.reduce((sum, f) => sum + f.bytes, 0)).toBe(FOUR_MIB);
			await assertValidatorPassed(validateVoicebox(exactFourMib));
		});
	});
});
