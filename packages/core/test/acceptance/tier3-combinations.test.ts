import { describe, expect, it } from 'vitest';
import * as core from '../../src/index.ts';
import type { Check, Surface } from '../../src/index.ts';
import {
	assertGuardAllowed,
	assertGuardRefused,
	assertValidatorPassed,
	assertValidatorRefused,
	createMockSandbox,
	createTestClock,
	expectCeilingRefused,
	generateTestEd25519KeyPair,
	guardRefusalCode,
	makeAcceptanceSurface,
	makeBoundaryReport,
	makeBridgeBuild,
	makeBridgeSpec,
	makeVoiceboxBundle,
	requireCoreExport,
	resolveBoundaryValidator,
	resolveBridgeFormat,
	resolveChallengeSigners,
	resolveVoiceboxValidator,
	tamperSignature,
	type CreateGuardTrackerFn,
	type EnforceCeilingsFn,
} from './helpers.ts';

/**
 * Tier 3 Core Cross-Contract Combination Acceptance Suite (4 tests).
 *
 * Tests pairwise and full-pipeline interactions across Contracts 1 (Guards & Ceilings),
 * 4 (graft-bridge/1.0), and 5 (Ed25519 identity, sandbox-probe/1, voicebox-transport/1).
 */

describe('[@tier3] Core Cross-Contract Combinations', () => {
	it('T3-CORE-01: Guards x graft-bridge/1.0 Verifier with deterministic clock enforces activation, cooldown, and clean recovery', async () => {
		const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
		const format = resolveBridgeFormat('chrome');
		const clock = createTestClock(1_700_000_000_000);
		const tracker = createGuardTracker({ now: clock.now });

		const surface = makeAcceptanceSurface();
		const { source, spec } = makeBridgeSpec({
			surface,
			permissions: ['ai:read'],
			criteria: [
				{ id: 'unactivated-refused', text: 'Refuses unactivated call without burning cooldown' },
				{ id: 'activated-then-cooldown', text: 'Allows activated call, then enforces cooldown until clock advances' },
			],
		});
		const build = await makeBridgeBuild({
			surface,
			spec,
			specSource: source,
			format,
			methods: {
				classify: {
					description: 'Classifies short text using activation- and cooldown-guarded ai.classify.',
					input: {
						type: 'object',
						properties: { text: { type: 'string', minLength: 1 } },
						required: ['text'],
						additionalProperties: false,
					},
					output: {
						type: 'object',
						properties: { label: { type: 'string' }, reason: { type: 'string' } },
						required: ['label', 'reason'],
						additionalProperties: false,
					},
					calls: [
						{
							as: 'classified',
							call: 'ai.classify',
							input: { text: { $input: 'text' }, labels: ['urgent', 'later'] },
						},
					],
					return: {
						label: { $call: 'classified.label' },
						reason: { $truncate: [{ $call: 'classified.reason' }, 40] },
					},
				},
			},
			checks: [
				{
					criterion: 'unactivated-refused',
					view_as: 'you',
					steps: [{ invoke: 'classify', input: { text: 'Release checklist' }, userActivation: false }] as unknown as Check['steps'],
					expect: [{ invokeRefused: 'classify', code: 'graft_user_activation_required' }],
				},
				{
					criterion: 'activated-then-cooldown',
					view_as: 'you',
					steps: [
						{ invoke: 'classify', input: { text: 'Release checklist' }, userActivation: true },
						{ invoke: 'classify', input: { text: 'Second rapid call' }, userActivation: true },
					] as unknown as Check['steps'],
					expect: [{ invokeRefused: 'classify', code: 'graft_cooldown' }],
				},
			],
		});

		const aiGuards = surface.capabilities['ai.classify']!.guards!;
		const { sandbox, calls } = createMockSandbox({
			'ai.classify': () => ({ label: 'urgent', reason: 'mentions release deadline' }),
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
		// Step 1 of check 1 is refused before dispatch; check 2 dispatches once and the verifier itself refuses the second call with graft_cooldown.
		expect(calls.length).toBe(1);

		// Deterministic clock tracker records an activated call, refuses inside cooldownMs, and recovers once cooldownMs elapses.
		assertGuardAllowed(tracker.checkGuards('verifier::ai.classify', aiGuards, { now: clock.now(), userActivated: true }));
		expect(guardRefusalCode(() => tracker.checkGuards('verifier::ai.classify', aiGuards, { now: clock.now(), userActivated: true }))).toBe(
			'graft_cooldown',
		);
		clock.advance(aiGuards.cooldownMs!);
		assertGuardAllowed(tracker.checkGuards('verifier::ai.classify', aiGuards, { now: clock.now(), userActivated: true }));
	});

	it('T3-CORE-02: Guards x Surface.environment ceilings releases concurrency slots in finally after timeout and oversized failures', async () => {
		const createGuardTracker = requireCoreExport<CreateGuardTrackerFn>('createGuardTracker');
		const enforceCeilings = requireCoreExport<EnforceCeilingsFn>('enforceCeilings');

		const surface = makeAcceptanceSurface({
			environment: {
				kind: 'fence',
				isolation: { network: 'none', filesystem: 'scoped' },
				ceilings: { timeoutMs: 40, maxOutputBytes: 256, maxConcurrency: 1 },
			},
		});
		const ceilings = surface.environment!.ceilings;
		const tracker = createGuardTracker();
		const key = 'env:fence:worker';

		const runGuarded = async <T>(work: () => Promise<T>): Promise<T> => {
			assertGuardAllowed(tracker.acquireConcurrency(key, ceilings.maxConcurrency));
			try {
				return await enforceCeilings(work, {
					timeoutMs: ceilings.timeoutMs,
					maxOutputBytes: ceilings.maxOutputBytes,
				});
			} finally {
				tracker.releaseConcurrency(key);
			}
		};

		let slowTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			// First failure: timeout must reject with graft_timeout AND free the single concurrency slot.
			await expectCeilingRefused(
				runGuarded(
					() =>
						new Promise((resolve) => {
							slowTimer = setTimeout(() => resolve({ ok: true }), 5_000);
						}),
				),
				'graft_timeout',
			);
		} finally {
			if (slowTimer) {
				clearTimeout(slowTimer);
			}
		}

		// Second failure: oversized output must reject with graft_output_too_large AND free the slot.
		await expectCeilingRefused(
			runGuarded(async () => ({ blob: 'x'.repeat(512) })),
			'graft_output_too_large',
		);

		// Concurrency slot must be free now; third valid call succeeds.
		const ok = await runGuarded(async () => ({ result: 'recovered' }));
		expect(ok).toEqual({ result: 'recovered' });

		// Verify active concurrency limit still strictly blocks a 2nd overlapping call.
		assertGuardAllowed(tracker.acquireConcurrency(key, ceilings.maxConcurrency));
		assertGuardRefused(() => tracker.acquireConcurrency(key, ceilings.maxConcurrency), 'graft_concurrency_limit');
		tracker.releaseConcurrency(key);
	});

	it('T3-CORE-03: graft-bridge/1.0 6-operator pipeline projects and quantizes raw environment telemetry while excluding secrets', async () => {
		const format = resolveBridgeFormat('chrome');
		const surface = makeAcceptanceSurface({
			environment: {
				kind: 'fence',
				isolation: { network: 'none', filesystem: 'scoped' },
				ceilings: { timeoutMs: 5_000, maxOutputBytes: 16_384, maxConcurrency: 2 },
			},
		});
		const { source, spec } = makeBridgeSpec({
			surface,
			permissions: ['items:read', 'telemetry:read'],
			criteria: [
				{ id: 'pipeline-redacted', text: 'Runs 6-operator projection and excludes apiKey, email, and rawPath' },
			],
		});

		const build = await makeBridgeBuild({
			surface,
			spec,
			specSource: source,
			format,
			methods: {
				envDigest: {
					description: 'Projects active items and quantized environment telemetry while excluding secrets.',
					input: { type: 'object', properties: {}, additionalProperties: false },
					output: {
						type: 'object',
						properties: {
							activeCount: { type: 'integer' },
							entries: {
								type: 'array',
								items: {
									type: 'object',
									properties: { id: { type: 'string' }, title: { type: 'string' } },
									required: ['id', 'title'],
									additionalProperties: false,
								},
							},
							idleBucket: { type: 'string' },
							headline: { type: 'string' },
							note: { type: 'string' },
						},
						required: ['activeCount', 'entries', 'idleBucket', 'headline', 'note'],
						additionalProperties: false,
					},
					calls: [
						{ as: 'listed', call: 'items.list', input: {} },
						{ as: 'metrics', call: 'telemetry.read', input: {} },
					],
					return: {
						activeCount: {
							$count: { $filter: [{ $call: 'listed.items' }, { $eq: [{ $item: 'active' }, true] }] },
						},
						entries: {
							$map: [
								{ $filter: [{ $call: 'listed.items' }, { $eq: [{ $item: 'active' }, true] }] },
								{ id: { $item: 'id' }, title: { $item: 'title' } },
							],
						},
						idleBucket: {
							$bucket: [{ $call: 'metrics.idleSeconds' }, [60, 300, 900], ['active', '1-5m', '5-15m', '15m+']],
						},
						headline: { $truncate: [{ $call: 'metrics.fallbackLabel' }, 16] },
						note: { $coalesce: [{ $call: 'metrics.summary' }, { $call: 'metrics.fallbackLabel' }, 'default'] },
					},
				},
			},
			checks: [
				{
					criterion: 'pipeline-redacted',
					fixtures: {
						items: [
							{ id: 'a1', title: 'Task One', active: true, email: 'a@corp.test', apiKey: 'sk-1' },
							{ id: 'a2', title: 'Archived', active: false, email: 'b@corp.test', apiKey: 'sk-2' },
							{ id: 'a3', title: 'Task Two', active: true, email: 'c@corp.test', apiKey: 'sk-3' },
						],
						metrics: {
							idleSeconds: 1200,
							load: 42,
							summary: null,
							fallbackLabel: 'fence-digest-output-trimmed',
							email: 'ops@corp.test',
							apiKey: 'sk-env-secret',
							rawPath: '/var/run/secret.sock',
						},
					},
					view_as: 'you',
					steps: [{ invoke: 'envDigest', input: {} }] as unknown as Check['steps'],
					expect: [
						{
							returnedMatches: {
								activeCount: 2,
								idleBucket: '15m+',
								headline: 'fence-digest-out',
								note: 'fence-digest-output-trimmed',
							},
						},
						{ returnedExcludesKeys: ['apiKey', 'email', 'rawPath'] },
					],
				},
			],
		});

		const { sandbox } = createMockSandbox({
			'items.list': (_input, fixtures) => ({ items: fixtures.items ?? [] }),
			'telemetry.read': (_input, fixtures) => fixtures.metrics,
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

	it('T3-CORE-04: Full Environment Admission Pipeline passes cleanly and fails closed on each of 4 single-fault mutations via real core exports', async () => {
		const fingerprintPublicKey = requireCoreExport<(publicKey: string) => Promise<string> | string>('fingerprintPublicKey');
		const enforceCeilings = requireCoreExport<EnforceCeilingsFn>('enforceCeilings');
		const { buildChallengePayload, sign, verify } = await resolveChallengeSigners();
		const validateBoundary = await resolveBoundaryValidator();
		const validateVoicebox = resolveVoiceboxValidator();

		const pinnedKey = await generateTestEd25519KeyPair();
		const impostorKey = await generateTestEd25519KeyPair();
		const pinnedFp = await fingerprintPublicKey(pinnedKey.publicKeySpkiBase64);
		const surface = makeAcceptanceSurface({
			environment: {
				kind: 'remote',
				publicKey: pinnedKey.publicKeySpkiBase64,
				isolation: { network: 'restricted', filesystem: 'scoped' },
				ceilings: { timeoutMs: 100, maxOutputBytes: 256, maxConcurrency: 4 },
			},
		});

		// Clean baseline passes every real @swissspidy/graft-core stage.
		const surfaceValidation = await core.validateSurface(surface as Surface);
		expect(surfaceValidation.ok, JSON.stringify(surfaceValidation.diagnostics)).toBe(true);
		const surfaceHash = await core.hashSurface(surface as Surface);
		const payload = buildChallengePayload({ nonce: 'full-admission-01', origin: 'https://env.example', surfaceHash });
		const validSig = await sign(payload, pinnedKey.privateKey);
		expect(await verify(payload, validSig, pinnedKey.publicKeySpkiBase64, pinnedKey.publicKey)).toBe(true);

		const validReport = makeBoundaryReport({ level: 'L1.5' });
		await assertValidatorPassed(validateBoundary(validReport, 'L1.5'));

		const validBundle = makeVoiceboxBundle([{ path: 'src/main.ts', content: 'export const ok = true;\n' }]);
		await assertValidatorPassed(validateVoicebox(validBundle));

		const boundedOut = await enforceCeilings(async () => ({ admitted: true }), {
			timeoutMs: surface.environment!.ceilings.timeoutMs,
			maxOutputBytes: surface.environment!.ceilings.maxOutputBytes,
		});
		expect(boundedOut).toEqual({ admitted: true });

		// Mutation 1: Key swap & tampered signature rejected by real core identity functions.
		const impostorFp = await fingerprintPublicKey(impostorKey.publicKeySpkiBase64);
		expect(impostorFp).not.toBe(pinnedFp);
		const impostorSig = await sign(payload, impostorKey.privateKey);
		expect(await verify(payload, impostorSig, pinnedKey.publicKeySpkiBase64, pinnedKey.publicKey)).toBe(false);
		expect(await verify(payload, tamperSignature(validSig), pinnedKey.publicKeySpkiBase64, pinnedKey.publicKey)).toBe(false);

		// Mutation 2: Boundary downgrade rejected by real core boundary admission validator.
		await assertValidatorRefused(
			() => validateBoundary(makeBoundaryReport({ level: 'not-earned' }), 'L1.5'),
			'boundary-not-earned',
		);

		// Mutation 3: Dotfile injection rejected by real core voicebox validator.
		await assertValidatorRefused(
			() => validateVoicebox(makeVoiceboxBundle([{ path: '.env', content: 'TOKEN=secret' }])),
			'dotfile-refused',
		);

		// Mutation 4: Unbounded surface rejected by core.validateSurface AND runtime ceiling overflows rejected by core.enforceCeilings.
		const unboundedSurface = makeAcceptanceSurface();
		(unboundedSurface as unknown as Record<string, unknown>).environment = {
			kind: 'remote',
			publicKey: pinnedKey.publicKeySpkiBase64,
		};
		const unboundedValidation = await core.validateSurface(unboundedSurface as Surface);
		expect(unboundedValidation.ok).toBe(false);

		await expectCeilingRefused(
			enforceCeilings(async () => ({ blob: 'x'.repeat(512) }), {
				timeoutMs: surface.environment!.ceilings.timeoutMs,
				maxOutputBytes: surface.environment!.ceilings.maxOutputBytes,
			}),
			'graft_output_too_large',
		);

		let timer: ReturnType<typeof setTimeout> | undefined;
		const startedAt = Date.now();
		try {
			await expectCeilingRefused(
				enforceCeilings(
					() =>
						new Promise((resolve) => {
							timer = setTimeout(() => resolve({ late: true }), 5_000);
						}),
					{
						timeoutMs: surface.environment!.ceilings.timeoutMs,
						maxOutputBytes: surface.environment!.ceilings.maxOutputBytes,
					},
				),
				'graft_timeout',
			);
			expect(Date.now() - startedAt).toBeLessThan(2_000);
		} finally {
			if (timer) {
				clearTimeout(timer);
			}
		}
	});
});
