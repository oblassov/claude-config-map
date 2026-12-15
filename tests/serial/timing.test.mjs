// The timing tests. They run on their own, after the parallel test files, so that no other Chromium shares the machine
// while they measure. Chromium needs sockets that the Claude Code sandbox blocks, so run them outside it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
	PAGE_URL,
	devtools,
	evaluate,
	loadPage,
	openJourneyTabOnSettledCanvas,
	pageData,
	startBrowser,
	stopBrowser,
} from "../browser.mjs";

before(startBrowser);
after(stopBrowser);

// Chromium resets ScriptDuration, in seconds, on each navigation, so after each load it holds that load's script time.
test("the median page-script time over 7 reloads is at most 500 ms", async () => {
	await devtools.send("Performance.enable");
	/** @type {number[]} */
	const times = [];
	for (let k = 0; k < 7; k++) {
		await loadPage(PAGE_URL.href);
		const { metrics } = await devtools.send("Performance.getMetrics");
		times.push(
			metrics.find((/** @type {{ name: string, value: number }} */ m) => m.name === "ScriptDuration").value * 1000,
		);
	}
	await devtools.send("Performance.disable");
	const median = times.sort((a, b) => a - b)[3];
	assert.ok(
		median <= 500,
		`median ${median.toFixed(0)} ms over the reloads ${times.map((t) => t.toFixed(0)).join(", ")} ms`,
	);
});

// The time of a step change is measured inside the page, from a step dot's click until it returns: the fit and
// updateGraphStyles(), without paint.
test("the median journey step change over all steps takes at most 20 ms", async () => {
	await loadPage(PAGE_URL.href);
	await openJourneyTabOnSettledCanvas();
	/** @type {number[]} */
	const times = [];
	for (const [journey, { steps }] of pageData.JOURNEYS.entries()) {
		await evaluate(`document.querySelectorAll("#journeyTabs .journey-pill")[${journey}].click()`);
		times.push(
			...(await evaluate(`(() => {
				const dots = document.querySelectorAll("#stepDots .step-dot");
				return Array.from({ length: ${steps.length} }, (_, step) => {
					const start = performance.now();
					dots[step].click();
					return performance.now() - start;
				});
			})()`)),
		);
	}
	const median = [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
	assert.ok(
		median <= 20,
		`median ${median.toFixed(1)} ms over ${times.length} steps: ${times.map((t) => t.toFixed(1)).join(", ")} ms`,
	);
});
