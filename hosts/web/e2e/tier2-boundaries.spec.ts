import { expect, test } from '@playwright/test';
import {
	AI_REFUSAL_CODE_RE,
	SAFE_MODE_ON_TEXT,
	addTask,
	assertDriftLocationsScrubbed,
	assertNoPageErrors,
	assertValidCustomizationBundle,
	assertValidHealthReportShape,
	assertValidHealthReportText,
	assertViewerCannotWrite,
	attachPageErrorGuard,
	expectRemixActivationRefused,
	expectRemixRejected,
	expectSlotDoesNotContainText,
	findTaskWriteButton,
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
	triggerAiTriageAction,
	triggerTaskActionInQueue,
	uniqueTaskTitle,
	waitForActivityUpdate,
} from './helpers.ts';

test.describe('[@tier2] Boundary, security refusal, and invariant enforcement cases', { tag: ['@tier2'] }, () => {
	test('Zero-spend AI allowance refuses AI triage when OFF and records refusal in HealthReport without crashing', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		// Elevate to admin so viewer-role denial (graft_not_allowed) cannot masquerade as zero-spend AI gating.
		await setViewerRole(page, 'admin');

		const aiToggle = page.getByTestId('ai-allowance-toggle');
		expect(await isToggleOn(aiToggle)).toBe(false);

		await triggerAiTriageAction(page);

		await expect
			.poll(async () => refusalCountMatching(await readHealthReport(page), AI_REFUSAL_CODE_RE))
			.toBeGreaterThanOrEqual(1);

		const report = await readHealthReport(page);
		assertValidHealthReportShape(report);
		await expect.poll(() => readHealthReportText(page)).not.toContain('Refusals: none');
		const text = await readHealthReportText(page);
		assertValidHealthReportText(text, report);

		assertNoPageErrors(getErrors, 'zero-spend AI refusal');
	});

	test('Malformed JSON is rejected by ContractSandbox verify and cannot activate cleanly', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		const beforeReport = await readHealthReport(page);
		const beforeServingIds = beforeReport.customizations
			.filter((c) => c.serving)
			.map((c) => c.id)
			.sort();

		const textarea = page.getByTestId('remix-json-textarea');
		const statusLocator = page.getByTestId('remix-status');
		await textarea.fill('{broken-json: [1, 2');

		const beforeVerifyStatus = (await readTextareaOrText(statusLocator)).trim();
		await page.getByTestId('remix-verify-button').click();
		await expectRemixRejected(page, beforeVerifyStatus);

		await expectRemixActivationRefused(page, { expectedServingIds: beforeServingIds });
		assertNoPageErrors(getErrors, 'malformed bundle rejection');
	});

	test('Tampered bundle with invalid provenance and mismatched spec hash is rejected by ContractSandbox', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		const beforeReport = await readHealthReport(page);
		const beforeServingIds = beforeReport.customizations
			.filter((c) => c.serving)
			.map((c) => c.id)
			.sort();

		await page.getByTestId('remix-export-button').click();
		const exported = await readRemixBundle(page);
		assertValidCustomizationBundle(exported);

		const tamperedSpecHash = `sha256:${'0'.repeat(64)}`;
		const tampered = {
			...exported,
			spec: {
				...exported.spec,
				hash: tamperedSpecHash,
			},
			provenance: {
				forkedFrom: {
					hash: 'not-a-valid-sha256-hash',
					url: 'https://user:secret@example.com/upstream',
				},
				createdAt: 'not-an-iso-timestamp',
			},
		};

		const statusLocator = page.getByTestId('remix-status');
		await page.getByTestId('remix-json-textarea').fill(JSON.stringify(tampered, null, 2));
		const beforeVerifyStatus = (await readTextareaOrText(statusLocator)).trim();
		await page.getByTestId('remix-verify-button').click();
		await expectRemixRejected(page, beforeVerifyStatus);

		await expectRemixActivationRefused(page, {
			forbiddenSpecHash: tamperedSpecHash,
			expectedServingIds: beforeServingIds,
		});
		assertNoPageErrors(getErrors, 'tampered bundle rejection');
	});

	test('Stale spec edit is rejected non-destructively with exact code spec-version-conflict', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		const before = await readHealthReport(page);
		const beforeServingCount = before.customizations.filter((c) => c.serving).length;
		expect(beforeServingCount).toBeGreaterThan(0);

		await page.getByTestId('concurrency-stale-test-button').click();
		const status = page.getByTestId('concurrency-status');
		await expect(status).toBeVisible();
		await expect(status).toContainText('spec-version-conflict');

		const after = await readHealthReport(page);
		assertValidHealthReportShape(after);
		expect(after.customizations.filter((c) => c.serving).length).toBe(beforeServingCount);

		assertNoPageErrors(getErrors, 'stale edit conflict');
	});

	test('Conflict-aware undo refuses with exact code undo-conflict after external modification', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		await setViewerRole(page, 'admin');

		const taskTitle = uniqueTaskTitle('UndoConflict');
		await addTask(page, taskTitle);
		await expect(page.getByTestId('slot-board-sidebar')).toContainText(taskTitle);

		const activityList = page.getByTestId('activity-list');
		await expect(activityList).toBeVisible();
		const beforeActivity = await readComposedText(activityList);

		await triggerTaskActionInQueue(page);
		await waitForActivityUpdate(page, beforeActivity);

		await page.getByTestId('modify-latest-externally-button').click();
		await page.getByTestId('undo-latest-button').click();

		const undoStatus = page.getByTestId('undo-status');
		await expect(undoStatus).toBeVisible();
		await expect(undoStatus).toContainText('undo-conflict');

		assertNoPageErrors(getErrors, 'undo conflict refusal');
	});

	test('Viewer role cannot execute write actions in slot-board-sidebar', async ({ page }) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		await setViewerRole(page, 'admin');
		const taskTitle = uniqueTaskTitle('RoleBoundary');
		await addTask(page, taskTitle);
		await expect(page.getByTestId('slot-board-sidebar')).toContainText(taskTitle);
		// Confirm an enabled write button exists for admin before downgrading to viewer.
		await expect.poll(async () => (await findTaskWriteButton(page)) !== null).toBe(true);

		await setViewerRole(page, 'viewer');

		const outcome = await assertViewerCannotWrite(page, taskTitle);
		if (outcome === 'hidden-or-disabled') {
			// Write actions are gated/hidden for viewer; elevating back to member restores them.
			await setViewerRole(page, 'member');
			await expect.poll(async () => (await findTaskWriteButton(page)) !== null).toBe(true);
		}

		assertNoPageErrors(getErrors, 'viewer role boundary');
	});

	test('Safe Mode stops all customizations from serving and prevents live updates into slot-board-sidebar', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		await openDemo(page, '/');
		await setToggle(page.getByTestId('safe-mode-toggle'), true);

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

		await expect.poll(() => readHealthReportText(page)).toContain(SAFE_MODE_ON_TEXT);

		const lockedTask = uniqueTaskTitle('SafeModeBlocked');
		await addTask(page, lockedTask);

		// Verify Safe Mode remains ON and the live update does not render into the locked slot.
		await page.waitForTimeout(400);
		await expectSlotDoesNotContainText(page.getByTestId('slot-board-sidebar'), lockedTask);
		const stillSafe = await readHealthReport(page);
		expect(stillSafe.safeMode).toBe(true);
		expect(stillSafe.customizations.every((c) => c.serving === false)).toBe(true);

		assertNoPageErrors(getErrors, 'safe mode boundary');
	});

	test('HealthReport scrubs query parameters, email PII, and fragments on / and /vanilla', async ({
		page,
	}) => {
		const getErrors = attachPageErrorGuard(page);

		const cases = [
			{
				route: '/?token=secret_tok_991&email=alice@example.com#private-hash-777',
				leaks: ['secret_tok_991', 'alice@example.com', 'private-hash-777', '?token='],
			},
			{
				route: '/vanilla?token=vanilla_secret_42&email=bob@example.com#vanilla-frag-88',
				leaks: ['vanilla_secret_42', 'bob@example.com', 'vanilla-frag-88', '?token='],
			},
		] as const;

		for (const testCase of cases) {
			await openDemo(page, testCase.route);
			const report = await readHealthReport(page);
			assertValidHealthReportShape(report);
			assertDriftLocationsScrubbed(report);

			const rawJson = await readTextareaOrText(page.getByTestId('health-report-json'));
			const formattedText = await readHealthReportText(page);
			assertValidHealthReportText(formattedText, report);

			for (const secret of testCase.leaks) {
				expect(rawJson, `HealthReport JSON must not leak "${secret}"`).not.toContain(secret);
				expect(formattedText, `HealthReport text must not leak "${secret}"`).not.toContain(secret);
			}
		}

		assertNoPageErrors(getErrors, 'PII scrubbing');
	});
});
