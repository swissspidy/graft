import { expect, test } from '@playwright/test';
import {
	AI_REFUSAL_CODE_RE,
	AI_WORKSPACE_REFUSAL_RE,
	SAFE_MODE_OFF_TEXT,
	SAFE_MODE_ON_TEXT,
	addTask,
	assertDriftLocationsScrubbed,
	assertNoPageErrors,
	assertSlotHasShadowRoot,
	assertValidCustomizationBundle,
	assertValidForkProvenance,
	assertValidHealthReportShape,
	assertValidHealthReportText,
	attachPageErrorGuard,
	expectRemixActivated,
	expectRemixRejected,
	expectRemixVerified,
	expectSlotDoesNotContainText,
	isToggleOn,
	openDemo,
	readComposedText,
	readHealthReport,
	readHealthReportText,
	readRemixBundle,
	readTextareaOrText,
	refusalCountMatching,
	setToggle,
	setViewerRole,
	totalRefusals,
	triggerAiTriageAction,
	triggerTaskActionInQueue,
	uniqueTaskTitle,
	waitForActivityUpdate,
	withTwoTabs,
} from './helpers.ts';

test.describe('[@tier4] Real-world end-to-end application workflows', { tag: ['@tier4'] }, () => {
	test('Scenario 1: Multi-tab collaborative Team Board triage with live React/Vanilla sync and undo-conflict protection', async ({
		context,
	}) => {
		await withTwoTabs(context, async (reactTab, vanillaTab) => {
			const reactErrors = attachPageErrorGuard(reactTab);
			const vanillaErrors = attachPageErrorGuard(vanillaTab);

			await openDemo(reactTab, '/');
			await openDemo(vanillaTab, '/vanilla');
			await assertSlotHasShadowRoot(vanillaTab.getByTestId('slot-board-sidebar'));
			await setViewerRole(reactTab, 'admin');

			const taskTitle = uniqueTaskTitle('ScenarioTriage');
			await addTask(reactTab, taskTitle);
			await expect(reactTab.getByTestId('slot-board-sidebar')).toContainText(taskTitle);
			await expect(vanillaTab.getByTestId('slot-board-sidebar')).toContainText(taskTitle);

			const activityList = reactTab.getByTestId('activity-list');
			await expect(activityList).toBeVisible();
			const beforeActivity = await readComposedText(activityList);

			await triggerTaskActionInQueue(reactTab);
			await waitForActivityUpdate(reactTab, beforeActivity);

			await reactTab.getByTestId('modify-latest-externally-button').click();
			await reactTab.getByTestId('undo-latest-button').click();
			await expect(reactTab.getByTestId('undo-status')).toContainText('undo-conflict');

			const reactHealth = await readHealthReport(reactTab);
			assertValidHealthReportShape(reactHealth);
			assertValidHealthReportText(await readHealthReportText(reactTab), reactHealth);

			const vanillaHealth = await readHealthReport(vanillaTab);
			assertValidHealthReportShape(vanillaHealth);
			assertValidHealthReportText(await readHealthReportText(vanillaTab), vanillaHealth);

			assertNoPageErrors(reactErrors, 'Scenario 1 React tab');
			assertNoPageErrors(vanillaErrors, 'Scenario 1 Vanilla tab');
		});
	});

	test('Scenario 2: Zero-backend Try & Remix / Fork lifecycle with tamper rejection, recovery, ContractSandbox verify, and live activation', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');

		await page.getByTestId('remix-export-button').click();
		const exported = await readRemixBundle(page);
		assertValidCustomizationBundle(exported);

		await page.getByTestId('remix-fork-button').click();
		let forked = await readRemixBundle(page);
		await expect
			.poll(async () => {
				forked = await readRemixBundle(page);
				return forked.provenance?.forkedFrom?.hash === exported.spec.hash;
			})
			.toBe(true);
		assertValidCustomizationBundle(forked);
		assertValidForkProvenance(forked, exported.spec.hash);
		const validForkJson = await readTextareaOrText(page.getByTestId('remix-json-textarea'));

		const tampered = {
			...forked,
			spec: { ...forked.spec, hash: `sha256:${'f'.repeat(64)}` },
			provenance: { forkedFrom: { hash: 'corrupted-hash' }, createdAt: 'not-a-date' },
		};
		const statusLocator = page.getByTestId('remix-status');
		const beforeTamperedStatus = (await readTextareaOrText(statusLocator)).trim();

		await page.getByTestId('remix-json-textarea').fill(JSON.stringify(tampered, null, 2));
		await page.getByTestId('remix-verify-button').click();
		const rejectedStatus = await expectRemixRejected(page, beforeTamperedStatus);

		await page.getByTestId('remix-json-textarea').fill(validForkJson);
		await page.getByTestId('remix-verify-button').click();
		const verifiedStatus = await expectRemixVerified(page, rejectedStatus);

		const beforeActivateRefusals = totalRefusals(await readHealthReport(page));
		await page.getByTestId('remix-activate-button').click();
		await expectRemixActivated(page, verifiedStatus);

		const liveTask = uniqueTaskTitle('ScenarioRemixLive');
		await addTask(page, liveTask);
		await expect(page.getByTestId('slot-board-sidebar')).toContainText(liveTask);

		const report = await readHealthReport(page);
		assertValidHealthReportShape(report);
		expect(report.safeMode).toBe(false);
		const servedFork = report.customizations.find(
			(c) => c.id === forked.spec.manifest.id && c.specHash === forked.spec.hash,
		);
		expect(servedFork).toBeDefined();
		expect(servedFork?.serving).toBe(true);
		expect(totalRefusals(report)).toBe(beforeActivateRefusals);
		assertValidHealthReportText(await readHealthReportText(page), report);

		assertNoPageErrors(getErrors, 'Scenario 2 Try & Remix lifecycle');
	});

	test('Scenario 3: AI Triage Brief zero-spend default refusal followed by explicit grant and preserved refusal telemetry', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		// Elevate to admin so viewer-role restrictions cannot masquerade as AI zero-spend gating.
		await setViewerRole(page, 'admin');

		const aiToggle = page.getByTestId('ai-allowance-toggle');
		expect(await isToggleOn(aiToggle)).toBe(false);

		const workspace = page.getByTestId('slot-workspace-panel');
		await expect(workspace).toBeVisible();
		await expect(workspace).toContainText(/\S+/);

		await triggerAiTriageAction(page);
		await expect
			.poll(async () => refusalCountMatching(await readHealthReport(page), AI_REFUSAL_CODE_RE))
			.toBeGreaterThanOrEqual(1);

		const reportAfterRefusal = await readHealthReport(page);
		assertValidHealthReportShape(reportAfterRefusal);
		const refusalsWhileOff = refusalCountMatching(reportAfterRefusal, AI_REFUSAL_CODE_RE);
		expect(refusalsWhileOff).toBeGreaterThanOrEqual(1);

		const beforeGrantText = await readComposedText(workspace);

		await setToggle(aiToggle, true);
		expect(await isToggleOn(aiToggle)).toBe(true);
		await triggerAiTriageAction(page);

		await expect
			.poll(async () => {
				const text = await readComposedText(workspace);
				return (
					text.length > 0 &&
					text !== beforeGrantText &&
					!/^\s*loading\b/i.test(text) &&
					!AI_REFUSAL_CODE_RE.test(text) &&
					!AI_WORKSPACE_REFUSAL_RE.test(text)
				);
			})
			.toBe(true);

		// Allow any delayed async refusal telemetry to settle before confirming refusal count stayed flat.
		await page.waitForTimeout(250);
		const settledText = await readComposedText(workspace);
		expect(settledText.length).toBeGreaterThan(0);
		expect(settledText).not.toMatch(AI_REFUSAL_CODE_RE);
		expect(settledText).not.toMatch(AI_WORKSPACE_REFUSAL_RE);

		const reportAfterGrant = await readHealthReport(page);
		assertValidHealthReportShape(reportAfterGrant);
		assertValidHealthReportText(await readHealthReportText(page), reportAfterGrant);
		expect(refusalCountMatching(reportAfterGrant, AI_REFUSAL_CODE_RE)).toBe(refusalsWhileOff);

		assertNoPageErrors(getErrors, 'Scenario 3 AI zero-spend-to-grant workflow');
	});

	test('Scenario 4: Concurrent edit conflict guard combined with Safe Mode emergency kill-switch, isolation, PII scrubbing, and recovery', async ({
		context,
	}) => {
		await withTwoTabs(context, async (tab1, tab2) => {
			const errors1 = attachPageErrorGuard(tab1);
			const errors2 = attachPageErrorGuard(tab2);

			await openDemo(tab1, '/?token=agent_secret_555&email=ops@example.com#frag_999');
			await openDemo(tab2, '/');

			await tab1.getByTestId('concurrency-stale-test-button').click();
			await expect(tab1.getByTestId('concurrency-status')).toContainText('spec-version-conflict');

			await setToggle(tab2.getByTestId('safe-mode-toggle'), true);
			await expect
				.poll(async () => {
					const report = await readHealthReport(tab2);
					return (
						report.safeMode === true &&
						report.customizations.length > 0 &&
						report.customizations.every((c) => c.serving === false)
					);
				})
				.toBe(true);
			await expect.poll(() => readHealthReportText(tab2)).toContain(SAFE_MODE_ON_TEXT);

			const isolatedTask = uniqueTaskTitle('KillSwitchIsolated');
			await addTask(tab1, isolatedTask);
			await expect(tab1.getByTestId('slot-board-sidebar')).toContainText(isolatedTask);

			await tab2.waitForTimeout(400);
			await expectSlotDoesNotContainText(tab2.getByTestId('slot-board-sidebar'), isolatedTask);

			await setToggle(tab2.getByTestId('safe-mode-toggle'), false);
			await expect
				.poll(async () => {
					const report = await readHealthReport(tab2);
					return report.safeMode === false && report.customizations.some((c) => c.serving);
				})
				.toBe(true);
			await expect.poll(() => readHealthReportText(tab2)).toContain(SAFE_MODE_OFF_TEXT);

			const recoveredTask = uniqueTaskTitle('PostKillSwitchRecovered');
			await addTask(tab1, recoveredTask);
			await expect(tab1.getByTestId('slot-board-sidebar')).toContainText(recoveredTask);
			await expect(tab2.getByTestId('slot-board-sidebar')).toContainText(recoveredTask);

			const tab1Health = await readHealthReport(tab1);
			assertValidHealthReportShape(tab1Health);
			assertDriftLocationsScrubbed(tab1Health);
			const tab1RawJson = await readTextareaOrText(tab1.getByTestId('health-report-json'));
			const tab1Text = await readHealthReportText(tab1);
			assertValidHealthReportText(tab1Text, tab1Health);
			for (const secret of ['agent_secret_555', 'ops@example.com', 'frag_999', '?token=']) {
				expect(tab1RawJson).not.toContain(secret);
				expect(tab1Text).not.toContain(secret);
			}

			const tab2Health = await readHealthReport(tab2);
			assertValidHealthReportShape(tab2Health);
			assertValidHealthReportText(await readHealthReportText(tab2), tab2Health);

			assertNoPageErrors(errors1, 'Scenario 4 Tab 1');
			assertNoPageErrors(errors2, 'Scenario 4 Tab 2');
		});
	});
});
