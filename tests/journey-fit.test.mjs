// Journey-fit tests: step through every journey at several window sizes and check where the page puts the cards, lines
// and labels of each step relative to the canvas and the dock. They have their own file so that they run in their own
// Chromium, in parallel with the other tests. Chromium needs sockets that the Claude Code sandbox blocks, so run them
// outside it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
/** @import { Box, Node, Point, Side, Step, WindowSize } from "./browser.mjs" */
import {
	PAGE_URL,
	assertNoErrorsDuring,
	atWindowSize,
	click,
	evaluate,
	loadPage,
	pageData,
	sampleEdgePaths,
	showGraphWithNothingSelected,
	startBrowser,
	stopBrowser,
} from "./browser.mjs";

/** @typedef {{ name: string, step: number, act: () => Promise<unknown> }} Moment */
/** @typedef {{ canvas: Box, dock: Box, cards: Record<string, Box>, labels: Record<string, Box>, lines: Record<string, Point[]>, viewBox: WindowSize, scale: number }} JourneyGeometry */
/** @typedef {{ journey: number, step: number, description: string, geometry: JourneyGeometry }} MomentCheck */
/** @typedef {{ a: number, b: number, c: number, d: number, e: number, f: number }} Matrix */

before(startBrowser);
after(stopBrowser);

// The window sizes the journey fit is tested at: the smoke tests' own size, a narrow laptop and a wide screen.
const JOURNEY_WINDOW_SIZES = [
	{ width: 780, height: 493 },
	{ width: 1024, height: 900 },
	{ width: 1600, height: 900 },
];

// The step changes the Journey Walkthrough offers, in an order that visits each kind from journey `journey`'s first
// step: a click on its pill, Next to the last step and on past it (Restart), the arrow keys, Prev and a click on each
// step dot. Each moment has a `name`, the `step` the change ends on and the `act` that makes it.
/**
 * @param {number} journey
 * @param {number} stepCount
 */
function journeyMoments(journey, stepCount) {
	/** @type {Moment[]} */
	const moments = [];
	const add = (/** @type {string} */ name, /** @type {number} */ step, /** @type {string} */ expression) =>
		moments.push({ name, step, act: () => evaluate(expression) });
	const pressKey = (/** @type {string} */ key) =>
		`window.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)} }))`;
	add("a click on the journey pill", 0, `document.querySelectorAll("#journeyTabs .journey-pill")[${journey}].click()`);
	for (let step = 1; step < stepCount; step++) add("Next", step, `document.getElementById("nextStepBtn").click()`);
	add("Restart", 0, `document.getElementById("nextStepBtn").click()`);
	add("the ArrowRight key", 1, pressKey("ArrowRight"));
	add("the ArrowLeft key", 0, pressKey("ArrowLeft"));
	add("Next", 1, `document.getElementById("nextStepBtn").click()`);
	add("Prev", 0, `document.getElementById("prevStepBtn").click()`);
	for (let step = 0; step < stepCount; step++) {
		add(`the dot of step ${step + 1}`, step, `document.querySelectorAll("#stepDots .step-dot")[${step}].click()`);
	}
	return moments;
}

// The map from each drawn edge's id to its points in map px, one every 2 px along its path. An edge's points do not
// change with the window or the step, so one sampling serves a whole test.
async function sampleEdgeLines() {
	return new Map((await sampleEdgePaths()).map(({ id, points }) => [id, points]));
}

// The screen rectangles of the canvas, the journey dock, the step's cards and the labels of its edges, keyed by id,
// the screen points of each of the step's edge lines, the width and height of the map's viewBox and the scale of the
// viewport's transform. The line points are the map points in `sampledLines`, mapped to the screen by the screen matrix
// that the page reports for each edge path.
/**
 * @param {Step} step
 * @param {Map<string, Point[]>} sampledLines
 * @returns {Promise<JourneyGeometry>}
 */
async function journeyGeometry(step, sampledLines) {
	/** @type {Omit<JourneyGeometry, "lines"> & { matrices: Record<string, Matrix> }} */
	const { matrices, ...geometry } = await evaluate(`(() => {
		const rect = (element) => {
			const { left, top, right, bottom } = element.getBoundingClientRect();
			return { left, top, right, bottom };
		};
		const svg = document.getElementById("graphSvg");
		const cards = {};
		for (const id of ${JSON.stringify(step.nodes)}) {
			cards[id] = rect(document.querySelector('#nodesLayer .node-group[data-id="' + id + '"]'));
		}
		const labels = {};
		const matrices = {};
		for (const id of ${JSON.stringify(step.edges)}) {
			labels[id] = rect(document.querySelector('.edge-label-group[data-id="' + id + '"]'));
			const path = document.querySelector('#edgesLayer .edge-group[data-id="' + id + '"] .edge-path');
			const { a, b, c, d, e, f } = path.getScreenCTM();
			matrices[id] = { a, b, c, d, e, f };
		}
		return {
			canvas: rect(svg),
			dock: rect(document.getElementById("journeyDock")),
			cards,
			labels,
			matrices,
			viewBox: { width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height },
			scale: Number(document.getElementById("viewport").getAttribute("transform").match(/scale\\(([\\d.]+)\\)/)[1]),
		};
	})()`);
	/** @type {Record<string, Point[]>} */
	const lines = {};
	for (const [id, { a, b, c, d, e, f }] of Object.entries(matrices)) {
		lines[id] = /** @type {Point[]} */ (sampledLines.get(id)).map(({ x, y }) => ({
			x: a * x + c * y + e,
			y: b * x + d * y + f,
		}));
	}
	return { ...geometry, lines };
}

// Opens the Journey Walkthrough tab and waits until the canvas stops changing size. The inspector drawer changes its
// width over 0.2 s after the window resizes, and the canvas follows it.
async function openJourneyTabOnSettledCanvas() {
	await click(`.nav-tab[data-view="journey"]`);
	const canvasSize = () =>
		evaluate(
			`(() => { const { width, height } = document.getElementById("graphSvg").getBoundingClientRect(); return width + "x" + height; })()`,
		);
	let size = await canvasSize();
	for (let settled = 0; settled < 100; settled += 5) {
		await new Promise((resolve) => setTimeout(resolve, 50));
		const next = await canvasSize();
		if (next === size) return;
		size = next;
	}
	assert.fail(`the canvas kept changing size, now ${size}`);
}

// Runs every journey's moments at each of the window `sizes`, and calls `check` after each with the
// journey and step indexes, a description of the moment and the geometry of the step's cards. `sampledLines` is the
// sampleEdgeLines() map that the geometry reads its edge lines from.
/**
 * @param {WindowSize[]} sizes
 * @param {Map<string, Point[]>} sampledLines
 * @param {(moment: MomentCheck) => unknown} check
 */
async function checkJourneyMoments(sizes, sampledLines, check) {
	for (const { width, height } of sizes) {
		await atWindowSize(width, height, async () => {
			await openJourneyTabOnSettledCanvas();
			for (const [journey, { steps }] of pageData.JOURNEYS.entries()) {
				for (const moment of journeyMoments(journey, steps.length)) {
					await moment.act();
					const description = `journey ${journey} at ${width} x ${height}, after ${moment.name} to step ${moment.step + 1}`;
					await check({
						journey,
						step: moment.step,
						description,
						geometry: await journeyGeometry(steps[moment.step], sampledLines),
					});
				}
			}
		});
	}
}

test("after each journey step change every highlighted card, line and label lies inside the canvas", async () => {
	await checkJourneyMoments(
		JOURNEY_WINDOW_SIZES,
		await sampleEdgeLines(),
		({ description, geometry: { canvas, cards, labels, lines } }) => {
			const inside = (/** @type {Box} */ box) =>
				box.left >= canvas.left - 0.5 &&
				box.right <= canvas.right + 0.5 &&
				box.top >= canvas.top - 0.5 &&
				box.bottom <= canvas.bottom + 0.5;
			for (const [id, card] of Object.entries(cards)) {
				assert.ok(
					inside(card),
					`${description}: card ${id} at ${JSON.stringify(card)} is not inside the canvas ${JSON.stringify(canvas)}`,
				);
			}
			for (const [id, label] of Object.entries(labels)) {
				assert.ok(
					inside(label),
					`${description}: the label of ${id} at ${JSON.stringify(label)} is not inside the canvas ${JSON.stringify(canvas)}`,
				);
			}
			for (const [id, points] of Object.entries(lines)) {
				const outside = points.filter(({ x, y }) => !inside({ left: x, right: x, top: y, bottom: y }));
				assert.deepEqual(
					outside,
					[],
					`${description}: these points of the line ${id} lie outside the canvas ${JSON.stringify(canvas)}`,
				);
			}
		},
	);
	await showGraphWithNothingSelected();
});

// The geometry of the step `step` as the fit puts it on the whole canvas: it hides the dock, clicks the dot of the
// current step `stepIndex` to fit again, and shows the dock.
/**
 * @param {number} stepIndex
 * @param {Step} step
 * @param {Map<string, Point[]>} sampledLines
 */
async function geometryWithDockHidden(stepIndex, step, sampledLines) {
	await evaluate(`document.getElementById("journeyDock").classList.remove("visible")`);
	await evaluate(`document.querySelectorAll("#stepDots .step-dot")[${stepIndex}].click()`);
	const geometry = await journeyGeometry(step, sampledLines);
	await evaluate(`document.getElementById("journeyDock").classList.add("visible")`);
	return geometry;
}

/**
 * @param {Box} a
 * @param {Box} b
 */
function overlap(a, b) {
	return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

// The ids of the cards and labels that overlap `dock` in `geometry`, and the ids of the lines with a point inside it.
/**
 * @param {JourneyGeometry} geometry
 * @param {Box} dock
 */
function itemsUnderDock({ cards, labels, lines }, dock) {
	return [
		...Object.entries(cards)
			.filter(([, card]) => overlap(card, dock))
			.map(([id]) => `card ${id}`),
		...Object.entries(labels)
			.filter(([, label]) => overlap(label, dock))
			.map(([id]) => `label of ${id}`),
		...Object.entries(lines)
			.filter(([, points]) => points.some((p) => overlap({ left: p.x, right: p.x, top: p.y, bottom: p.y }, dock)))
			.map(([id]) => `line ${id}`),
	];
}

test("a journey step change leaves no card, line or label under the dock where the whole-canvas fit puts one", async () => {
	const sampledLines = await sampleEdgeLines();
	await checkJourneyMoments(JOURNEY_WINDOW_SIZES, sampledLines, async ({ journey, step, description, geometry }) => {
		const whole = await geometryWithDockHidden(step, pageData.JOURNEYS[journey].steps[step], sampledLines);
		if (itemsUnderDock(whole, geometry.dock).length === 0) return;
		assert.deepEqual(
			itemsUnderDock(geometry, geometry.dock),
			[],
			`${description}: these items lie under the dock ${JSON.stringify(geometry.dock)}`,
		);
	});
	await showGraphWithNothingSelected();
});

test("where the window leaves no room beside the dock, a journey step change fits the whole canvas and reports no error", async () => {
	const sampledLines = await sampleEdgeLines();
	await assertNoErrorsDuring(() =>
		checkJourneyMoments(
			[{ width: 480, height: 493 }],
			sampledLines,
			async ({ journey, step, description, geometry }) => {
				const whole = await geometryWithDockHidden(step, pageData.JOURNEYS[journey].steps[step], sampledLines);
				for (const [id, card] of Object.entries(geometry.cards)) {
					for (const side of /** @type {Side[]} */ (["left", "top", "right", "bottom"])) {
						assert.ok(
							Math.abs(card[side] - whole.cards[id][side]) < 0.5,
							`${description}: the ${side} of card ${id} is ${card[side]}, not ${whole.cards[id][side]}`,
						);
					}
				}
			},
		),
	);
	await showGraphWithNothingSelected();
});

test("the Focus button returns the cards of a journey step to where the step change put them", async () => {
	const step = pageData.JOURNEYS[0].steps[1];
	const sampledLines = await sampleEdgeLines();
	for (const { width, height } of JOURNEY_WINDOW_SIZES) {
		await atWindowSize(width, height, async () => {
			await openJourneyTabOnSettledCanvas();
			await click(`#stepDots .step-dot:nth-child(2)`);
			const fitted = await journeyGeometry(step, sampledLines);
			await click("#zoomInBtn");
			assert.notDeepEqual(
				(await journeyGeometry(step, sampledLines)).cards,
				fitted.cards,
				"the zoom button moved no card",
			);
			await click("#focusStepBtn");
			assert.deepEqual((await journeyGeometry(step, sampledLines)).cards, fitted.cards, `at ${width} x ${height}`);
		});
	}
	await showGraphWithNothingSelected();
});

test("opening the Journey Walkthrough tab fits the cards of the current step as a step change does", async () => {
	const sampledLines = await sampleEdgeLines();
	for (const { width, height } of JOURNEY_WINDOW_SIZES) {
		await atWindowSize(width, height, async () => {
			await openJourneyTabOnSettledCanvas();
			for (const [journey, { steps }] of pageData.JOURNEYS.entries()) {
				for (const [stepIndex, step] of steps.entries()) {
					await click(`#journeyTabs .journey-pill:nth-child(${journey + 1})`);
					await click(`#stepDots .step-dot:nth-child(${stepIndex + 1})`);
					const fitted = await journeyGeometry(step, sampledLines);
					await click(`.nav-tab[data-view="graph"]`);
					await click("#zoomInBtn");
					assert.notDeepEqual(
						(await journeyGeometry(step, sampledLines)).cards,
						fitted.cards,
						"the zoom button moved no card",
					);
					await click(`.nav-tab[data-view="journey"]`);
					assert.deepEqual(
						(await journeyGeometry(step, sampledLines)).cards,
						fitted.cards,
						`journey ${journey}, step ${stepIndex + 1} at ${width} x ${height}`,
					);
				}
			}
		});
	}
	await showGraphWithNothingSelected();
});

// The boxes of the labels of a step's edges in map px, as the page draws them.
/**
 * @param {Step} step
 * @returns {Promise<Box[]>}
 */
function journeyLabelBoxes(step) {
	return evaluate(`${JSON.stringify(step.edges)}.map((id) => {
		const { x, y, width, height } = document.querySelector('.edge-label-group[data-id="' + id + '"]').getBBox();
		return { left: x, top: y, right: x + width, bottom: y + height };
	})`);
}

// The fit the Journey Walkthrough must give the highlighted items of one step, worked out from the spec alone.
// `geometry` is a journeyGeometry() result and `items` the step's cards, labels and lines in map px. The fit is `scale`
// and the `area` it centers the items' box in: the whole canvas, or the larger-scale one of the rectangles right of and
// below the dock when an item of the whole-canvas fit lies under the dock, and a tie goes to the right. A line lies under
// the dock where one of its points does. `boxOnlyLine` tells whether a line's box meets the dock under the whole-canvas
// fit while none of its points does.
/**
 * @param {JourneyGeometry} geometry
 * @param {{ cards: Box[], labels: Box[], lines: Point[][] }} items
 */
function expectedJourneyFit({ canvas, dock, viewBox }, { cards, labels, lines }) {
	const { FIT_MARGIN, FIT_MAX_SCALE } = pageData;
	// The map is letterboxed in the canvas, so one map pixel shows as `pixel` screen px.
	const pixel = Math.min((canvas.right - canvas.left) / viewBox.width, (canvas.bottom - canvas.top) / viewBox.height);
	const boxes = [...cards, ...labels];
	const points = lines.flat();
	const minX = Math.min(...boxes.map((b) => b.left), ...points.map((p) => p.x));
	const maxX = Math.max(...boxes.map((b) => b.right), ...points.map((p) => p.x));
	const minY = Math.min(...boxes.map((b) => b.top), ...points.map((p) => p.y));
	const maxY = Math.max(...boxes.map((b) => b.bottom), ...points.map((p) => p.y));
	const fitIn = (/** @type {Box} */ area) => {
		const width = area.right - area.left - 2 * FIT_MARGIN;
		const height = area.bottom - area.top - 2 * FIT_MARGIN;
		if (width <= 0 || height <= 0) return null;
		const scale = Math.min(FIT_MAX_SCALE, width / (pixel * (maxX - minX)), height / (pixel * (maxY - minY)));
		return { scale, area, centerX: (area.left + area.right) / 2, centerY: (area.top + area.bottom) / 2 };
	};
	const whole = fitIn(canvas);
	const onScreenX = (/** @type {number} */ x) => whole.centerX + pixel * whole.scale * (x - (minX + maxX) / 2);
	const onScreenY = (/** @type {number} */ y) => whole.centerY + pixel * whole.scale * (y - (minY + maxY) / 2);
	const onScreen = (/** @type {Box} */ b) => ({
		left: onScreenX(b.left),
		top: onScreenY(b.top),
		right: onScreenX(b.right),
		bottom: onScreenY(b.bottom),
	});
	const pointsUnderDock = lines.map((line) =>
		line.filter((p) =>
			overlap({ left: onScreenX(p.x), right: onScreenX(p.x), top: onScreenY(p.y), bottom: onScreenY(p.y) }, dock),
		),
	);
	const underDock = boxes.some((b) => overlap(onScreen(b), dock)) || pointsUnderDock.some((hit) => hit.length > 0);
	const boxOnlyLine = lines.some(
		(line, k) =>
			pointsUnderDock[k].length === 0 &&
			overlap(
				onScreen({
					left: Math.min(...line.map((p) => p.x)),
					right: Math.max(...line.map((p) => p.x)),
					top: Math.min(...line.map((p) => p.y)),
					bottom: Math.max(...line.map((p) => p.y)),
				}),
				dock,
			),
	);
	if (!underDock) return { ...whole, kind: "whole canvas", boxOnlyLine };
	const right = fitIn({ ...canvas, left: dock.right });
	const below = fitIn({ ...canvas, top: dock.bottom });
	if (right && (!below || right.scale >= below.scale)) {
		return {
			...right,
			kind: below && right.scale === below.scale ? "tie, so right of the dock" : "right of the dock",
			boxOnlyLine,
		};
	}
	return below ? { ...below, kind: "below the dock", boxOnlyLine } : { ...whole, kind: "whole canvas", boxOnlyLine };
}

test("a journey step change fits the cards, lines and labels in the larger of the rectangles right of and below the dock, a tie goes right, and no fit passes the scale cap", async () => {
	const kinds = new Set();
	const capped = new Set();
	let boxOnlyFits = 0;
	const sampledLines = await sampleEdgeLines();
	// 780 x 493 leaves room only right of the dock, 600 x 900 favors the rectangle below it and 780 x 800 leaves both
	// rectangles room for a small step, which both cap.
	const sizes = [...JOURNEY_WINDOW_SIZES, { width: 600, height: 900 }, { width: 780, height: 800 }];
	await checkJourneyMoments(sizes, sampledLines, async ({ journey, step, description, geometry }) => {
		const stepData = pageData.JOURNEYS[journey].steps[step];
		const cards = stepData.nodes.map((id) => {
			const n = /** @type {Node} */ (pageData.NODES.find((node) => node.id === id));
			return { left: n.x, top: n.y, right: n.x + n.w, bottom: n.y + n.h };
		});
		const expected = expectedJourneyFit(geometry, {
			cards,
			labels: await journeyLabelBoxes(stepData),
			lines: stepData.edges.map((id) => /** @type {Point[]} */ (sampledLines.get(id))),
		});
		kinds.add(expected.kind);
		if (expected.scale === pageData.FIT_MAX_SCALE) capped.add(expected.kind);
		if (expected.boxOnlyLine && expected.kind === "whole canvas") boxOnlyFits++;
		assert.ok(
			Math.abs(geometry.scale - expected.scale) <= 0.0005 * expected.scale + 0.00005,
			`${description}: the scale is ${geometry.scale}, not ${expected.scale} (${expected.kind})`,
		);
		const screenBoxes = [...Object.values(geometry.cards), ...Object.values(geometry.labels)];
		const screenPoints = Object.values(geometry.lines).flat();
		const center = {
			x:
				(Math.min(...screenBoxes.map((b) => b.left), ...screenPoints.map((p) => p.x)) +
					Math.max(...screenBoxes.map((b) => b.right), ...screenPoints.map((p) => p.x))) /
				2,
			y:
				(Math.min(...screenBoxes.map((b) => b.top), ...screenPoints.map((p) => p.y)) +
					Math.max(...screenBoxes.map((b) => b.bottom), ...screenPoints.map((p) => p.y))) /
				2,
		};
		assert.ok(
			Math.abs(center.x - expected.centerX) < 1 && Math.abs(center.y - expected.centerY) < 1,
			`${description}: the items are centered at ${center.x}, ${center.y}, not at ${expected.centerX}, ${expected.centerY} (${expected.kind})`,
		);
	});
	assert.deepEqual(
		[...kinds].sort(),
		["below the dock", "right of the dock", "tie, so right of the dock", "whole canvas"],
		"the window sizes left a kind of fit untested",
	);
	assert.ok(capped.size > 0, "no step reached the scale cap");
	assert.ok(
		boxOnlyFits > 0,
		"no step has a line whose box meets the dock while its points do not, with a whole-canvas fit",
	);
	await showGraphWithNothingSelected();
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
