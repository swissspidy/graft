import { expect, test } from '@playwright/test';
import {
	AI_REFUSAL_CODE_RE,
	AI_WORKSPACE_REFUSAL_RE,
	SAFE_MODE_OFF_TEXT,
	SAFE_MODE_ON_TEXT,
	addTask,
	assertNoPageErrors,
	assertSlotHasShadowRoot,
	assertValidCustomizationBundle,
	assertValidForkProvenance,
	assertValidHealthReportShape,
	assertValidHealthReportText,
	attachPageErrorGuard,
	expectRemixActivated,
	expectRemixVerified,
	expectUndoSucceeded,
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
} from './helpers.ts';

test.describe('[@tier1] Core feature coverage across React and Vanilla web host mounts', { tag: ['@tier1'] }, () => {
	test('React mount on / boots host, mounts both slots, renders live task queue, and emits zero page errors', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');

		const sidebar = page.getByTestId('slot-board-sidebar');
		const workspace = page.getByTestId('slot-workspace-panel');
		await expect(sidebar).toBeVisible();
		await expect(workspace).toBeVisible();
		await expect(sidebar).toContainText(/\S+/);

		const report = await readHealthReport(page);
		assertValidHealthReportShape(report);
		expect(report.safeMode).toBe(false);
		expect(report.customizations.length).toBeGreaterThan(0);
		expect(report.customizations.some((c) => c.serving)).toBe(true);

		assertNoPageErrors(getErrors, '/');
	});

	test('Vanilla mount on /vanilla attaches open Shadow DOM and renders live task queue with zero page errors', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/vanilla');

		const sidebar = page.getByTestId('slot-board-sidebar');
		await assertSlotHasShadowRoot(sidebar);
		await expect(sidebar).toContainText(/\S+/);
		await expect
			.poll(async () => (await readComposedText(sidebar)).length)
			.toBeGreaterThan(0);

		const report = await readHealthReport(page);
		assertValidHealthReportShape(report);
		expect(report.safeMode).toBe(false);
		expect(report.customizations.length).toBeGreaterThan(0);

		assertNoPageErrors(getErrors, '/vanilla');
	});

	test('In-app task creation reactively updates slot-board-sidebar without page reload on / and /vanilla', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		const reactTask = uniqueTaskTitle('ReactLiveTask');
		await addTask(page, reactTask);
		await expect(page.getByTestId('slot-board-sidebar')).toContainText(reactTask);

		await openDemo(page, '/vanilla');
		const vanillaTask = uniqueTaskTitle('VanillaLiveTask');
		await addTask(page, vanillaTask);
		await expect(page.getByTestId('slot-board-sidebar')).toContainText(vanillaTask);

		assertNoPageErrors(getErrors, 'reactive task creation');
	});

	test('Viewer role selector switches cleanly across viewer, member, and admin', async ({ page }) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		await setViewerRole(page, 'viewer');
		await setViewerRole(page, 'member');
		await setViewerRole(page, 'admin');

		const report = await readHealthReport(page);
		assertValidHealthReportShape(report);
		assertNoPageErrors(getErrors, 'viewer role switching');
	});

	test('Safe Mode toggle transitions HealthReport JSON and formatted text between ON and off', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		const toggle = page.getByTestId('safe-mode-toggle');
		expect(await isToggleOn(toggle)).toBe(false);

		const initialReport = await readHealthReport(page);
		expect(initialReport.safeMode).toBe(false);
		await expect.poll(() => readHealthReportText(page)).toContain(SAFE_MODE_OFF_TEXT);

		await setToggle(toggle, true);
		await expect
			.poll(async () => {
				const report = await readHealthReport(page);
				return (
					report.safeMode === true &&
					report.customizations.length > 0 &&
					report.customizations.every((c) => c.serving === false)
				);
			})
			.toBe(true);
		const safeReport = await readHealthReport(page);
		assertValidHealthReportShape(safeReport);
		expect(safeReport.safeMode).toBe(true);
		expect(safeReport.customizations.length).toBeGreaterThan(0);
		expect(safeReport.customizations.every((c) => c.serving === false)).toBe(true);
		await expect.poll(() => readHealthReportText(page)).toContain(SAFE_MODE_ON_TEXT);

		await setToggle(toggle, false);
		await expect
			.poll(async () => (await readHealthReport(page)).safeMode)
			.toBe(false);
		await expect.poll(() => readHealthReportText(page)).toContain(SAFE_MODE_OFF_TEXT);

		assertNoPageErrors(getErrors, 'safe mode toggle');
	});

	test('AI allowance toggle defaults to OFF and enables AI triage in slot-workspace-panel when toggled ON', async ({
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

		// First exercise zero-spend OFF state so the subsequent ON state must genuinely transition
		// out of a refused baseline rather than vacuously passing on static placeholder copy.
		await triggerAiTriageAction(page);
		await expect
			.poll(async () => refusalCountMatching(await readHealthReport(page), AI_REFUSAL_CODE_RE))
			.toBeGreaterThanOrEqual(1);

		const beforeGrantText = await readComposedText(workspace);
		const beforeGrantRefusals = refusalCountMatching(
			await readHealthReport(page),
			AI_REFUSAL_CODE_RE,
		);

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

		const afterRefusals = refusalCountMatching(await readHealthReport(page), AI_REFUSAL_CODE_RE);
		expect(afterRefusals).toBe(beforeGrantRefusals);

		assertNoPageErrors(getErrors, 'ai allowance enabled');
	});

	test('Try & Remix export, fork, verify, and activate happy path produces valid forkedFrom provenance', async ({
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

		const statusLocator = page.getByTestId('remix-status');
		const beforeVerifyStatus = (await readTextareaOrText(statusLocator)).trim();
		await page.getByTestId('remix-verify-button').click();
		const verifyStatus = await expectRemixVerified(page, beforeVerifyStatus);

		const beforeActivateRefusals = totalRefusals(await readHealthReport(page));
		await page.getByTestId('remix-activate-button').click();
		const activateStatus = await expectRemixActivated(page, verifyStatus);
		expect(activateStatus).not.toBe(verifyStatus);

		const report = await readHealthReport(page);
		assertValidHealthReportShape(report);
		expect(report.safeMode).toBe(false);
		const servedFork = report.customizations.find(
			(c) => c.id === forked.spec.manifest.id && c.specHash === forked.spec.hash,
		);
		expect(servedFork).toBeDefined();
		expect(servedFork?.serving).toBe(true);
		expect(totalRefusals(report)).toBe(beforeActivateRefusals);

		assertNoPageErrors(getErrors, 'try & remix happy path');
	});

	test('Optimistic concurrency stale edit check rejects with exact code spec-version-conflict', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		await page.getByTestId('concurrency-stale-test-button').click();

		const status = page.getByTestId('concurrency-status');
		await expect(status).toBeVisible();
		await expect(status).toContainText('spec-version-conflict');

		assertNoPageErrors(getErrors, 'optimistic concurrency check');
	});

	test('Conflict-aware undo happy path records task write in activity-list and undoes cleanly', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		await setViewerRole(page, 'admin');

		const taskTitle = uniqueTaskTitle('UndoHappy');
		await addTask(page, taskTitle);
		const sidebar = page.getByTestId('slot-board-sidebar');
		await expect(sidebar).toContainText(taskTitle);

		const activityList = page.getByTestId('activity-list');
		await expect(activityList).toBeVisible();
		const beforeActivity = await readComposedText(activityList);

		// Target the newly created task's specific row (not a seeded task) and verify open -> done -> open
		const taskRow = sidebar.locator('tr').filter({ hasText: taskTitle }).last();
		await expect(taskRow.locator('td', { hasText: /^open$/i })).toBeVisible();
		await taskRow.getByRole('button', { name: /mark done/i }).click();
		await waitForActivityUpdate(page, beforeActivity);
		await expect(taskRow.locator('td', { hasText: /^done$/i })).toBeVisible();

		const undoStatus = page.getByTestId('undo-status');
		const beforeUndoStatus = (await readTextareaOrText(undoStatus)).trim();
		await page.getByTestId('undo-latest-button').click();
		await expectUndoSucceeded(page, beforeUndoStatus);
		await expect(taskRow.locator('td', { hasText: /^open$/i })).toBeVisible();

		assertNoPageErrors(getErrors, 'conflict-aware undo happy path');
	});

	test('HealthReport JSON and plain-English text conform to core health contract on / and /vanilla', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		for (const route of ['/', '/vanilla'] as const) {
			await openDemo(page, route);
			const report = await readHealthReport(page);
			assertValidHealthReportShape(report);
			expect(report.customizations.length).toBeGreaterThan(0);

			const text = await readHealthReportText(page);
			assertValidHealthReportText(text, report);
		}

		assertNoPageErrors(getErrors, 'health report contract');
	});
});
