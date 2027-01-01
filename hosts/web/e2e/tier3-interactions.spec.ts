import { expect, test } from '@playwright/test';
import {
	PERMISSION_REFUSAL_CODE_RE,
	SAFE_MODE_OFF_TEXT,
	SAFE_MODE_ON_TEXT,
	addTask,
	assertNoPageErrors,
	assertSlotHasShadowRoot,
	assertValidCustomizationBundle,
	assertValidForkProvenance,
	assertValidHealthReportShape,
	assertValidHealthReportText,
	assertViewerCannotWrite,
	attachPageErrorGuard,
	expectRemixActivated,
	expectRemixVerified,
	expectSlotDoesNotContainText,
	findTaskWriteButton,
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
	triggerTaskActionInQueue,
	uniqueTaskTitle,
	waitForActivityUpdate,
	withTwoTabs,
} from './helpers.ts';

test.describe('[@tier3] Cross-feature pairwise interactions', { tag: ['@tier3'] }, () => {
	test('Cross-tab BroadcastChannel live reactivity syncs React / Tab 1 to React / Tab 2 without reload', async ({
		context,
	}) => {
		await withTwoTabs(context, async (tab1, tab2) => {
			const errors1 = attachPageErrorGuard(tab1);
			const errors2 = attachPageErrorGuard(tab2);

			await openDemo(tab1, '/');
			await openDemo(tab2, '/');

			const taskTitle = uniqueTaskTitle('CrossTabReact');
			await addTask(tab1, taskTitle);

			await expect(tab1.getByTestId('slot-board-sidebar')).toContainText(taskTitle);
			await expect(tab2.getByTestId('slot-board-sidebar')).toContainText(taskTitle);

			assertNoPageErrors(errors1, 'Tab 1 (/)');
			assertNoPageErrors(errors2, 'Tab 2 (/)');
		});
	});

	test('Cross-framework BroadcastChannel live sync propagates bidirectionally between React / and Vanilla /vanilla Shadow DOM', async ({
		context,
	}) => {
		await withTwoTabs(context, async (reactTab, vanillaTab) => {
			const reactErrors = attachPageErrorGuard(reactTab);
			const vanillaErrors = attachPageErrorGuard(vanillaTab);

			await openDemo(reactTab, '/');
			await openDemo(vanillaTab, '/vanilla');
			await assertSlotHasShadowRoot(vanillaTab.getByTestId('slot-board-sidebar'));

			const reactToVanillaTask = uniqueTaskTitle('ReactToVanilla');
			await addTask(reactTab, reactToVanillaTask);
			await expect(reactTab.getByTestId('slot-board-sidebar')).toContainText(reactToVanillaTask);
			await expect(vanillaTab.getByTestId('slot-board-sidebar')).toContainText(reactToVanillaTask);

			const vanillaToReactTask = uniqueTaskTitle('VanillaToReact');
			await addTask(vanillaTab, vanillaToReactTask);
			await expect(vanillaTab.getByTestId('slot-board-sidebar')).toContainText(vanillaToReactTask);
			await expect(reactTab.getByTestId('slot-board-sidebar')).toContainText(vanillaToReactTask);

			assertNoPageErrors(reactErrors, 'React tab');
			assertNoPageErrors(vanillaErrors, 'Vanilla tab');
		});
	});

	test('Safe Mode revokes live cross-tab subscription in Tab 2 and recovers cleanly once disabled', async ({
		context,
	}) => {
		await withTwoTabs(context, async (tab1, tab2) => {
			const errors1 = attachPageErrorGuard(tab1);
			const errors2 = attachPageErrorGuard(tab2);

			await openDemo(tab1, '/');
			await openDemo(tab2, '/');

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

			const taskDuringSafeMode = uniqueTaskTitle('BlockedWhileSafe');
			await addTask(tab1, taskDuringSafeMode);
			await expect(tab1.getByTestId('slot-board-sidebar')).toContainText(taskDuringSafeMode);

			await tab2.waitForTimeout(400);
			await expectSlotDoesNotContainText(tab2.getByTestId('slot-board-sidebar'), taskDuringSafeMode);

			await setToggle(tab2.getByTestId('safe-mode-toggle'), false);
			await expect
				.poll(async () => {
					const report = await readHealthReport(tab2);
					return report.safeMode === false && report.customizations.some((c) => c.serving);
				})
				.toBe(true);
			await expect.poll(() => readHealthReportText(tab2)).toContain(SAFE_MODE_OFF_TEXT);

			const taskAfterRecovery = uniqueTaskTitle('RecoveredLive');
			await addTask(tab1, taskAfterRecovery);
			await expect(tab1.getByTestId('slot-board-sidebar')).toContainText(taskAfterRecovery);
			await expect(tab2.getByTestId('slot-board-sidebar')).toContainText(taskAfterRecovery);

			assertNoPageErrors(errors1, 'Tab 1');
			assertNoPageErrors(errors2, 'Tab 2');
		});
	});

	test('Viewer role preserves live read subscription across tabs while restricting write actions until elevated', async ({
		context,
	}) => {
		await withTwoTabs(context, async (tab1, tab2) => {
			const errors1 = attachPageErrorGuard(tab1);
			const errors2 = attachPageErrorGuard(tab2);

			await openDemo(tab1, '/');
			await openDemo(tab2, '/');

			await setViewerRole(tab2, 'viewer');

			const liveReadTask = uniqueTaskTitle('ViewerLiveRead');
			await addTask(tab1, liveReadTask);
			await expect(tab2.getByTestId('slot-board-sidebar')).toContainText(liveReadTask);

			await assertViewerCannotWrite(tab2, liveReadTask);

			await setViewerRole(tab2, 'member');
			await expect.poll(async () => (await findTaskWriteButton(tab2)) !== null).toBe(true);

			const beforeMemberRefusals = refusalCountMatching(
				await readHealthReport(tab2),
				PERMISSION_REFUSAL_CODE_RE,
			);
			const activityList = tab2.getByTestId('activity-list');
			await expect(activityList).toBeVisible();
			const beforeActivity = await readComposedText(activityList);

			await triggerTaskActionInQueue(tab2);
			await waitForActivityUpdate(tab2, beforeActivity);

			const afterMemberRefusals = refusalCountMatching(
				await readHealthReport(tab2),
				PERMISSION_REFUSAL_CODE_RE,
			);
			expect(afterMemberRefusals).toBe(beforeMemberRefusals);

			const postElevationTask = uniqueTaskTitle('MemberLiveRead');
			await addTask(tab1, postElevationTask);
			await expect(tab2.getByTestId('slot-board-sidebar')).toContainText(postElevationTask);

			assertNoPageErrors(errors1, 'Tab 1');
			assertNoPageErrors(errors2, 'Tab 2');
		});
	});

	test('Try & Remix fork, ContractSandbox verify, and activate preserve live slot reactivity and HealthReport integrity', async ({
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

		const beforeRefusals = totalRefusals(await readHealthReport(page));
		const statusLocator = page.getByTestId('remix-status');
		const beforeVerifyStatus = (await readTextareaOrText(statusLocator)).trim();

		await page.getByTestId('remix-verify-button').click();
		const verifiedStatus = await expectRemixVerified(page, beforeVerifyStatus);

		await page.getByTestId('remix-activate-button').click();
		await expectRemixActivated(page, verifiedStatus);

		const postRemixTask = uniqueTaskTitle('PostRemixLive');
		await addTask(page, postRemixTask);
		await expect(page.getByTestId('slot-board-sidebar')).toContainText(postRemixTask);

		const report = await readHealthReport(page);
		assertValidHealthReportShape(report);
		expect(report.safeMode).toBe(false);
		expect(report.customizations.length).toBeGreaterThan(0);
		const servedFork = report.customizations.find(
			(c) => c.id === forked.spec.manifest.id && c.specHash === forked.spec.hash,
		);
		expect(servedFork).toBeDefined();
		expect(servedFork?.serving).toBe(true);
		expect(totalRefusals(report)).toBe(beforeRefusals);
		assertValidHealthReportText(await readHealthReportText(page), report);

		assertNoPageErrors(getErrors, 'remix + verify + activate + health');
	});
});
