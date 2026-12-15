// Journey-fit tests: step through every journey at several window sizes and check where the page puts the cards, lines
// and labels of each step relative to the canvas and the dock. They have their own file so that they run in their own
// Chromium, in parallel with the other tests. Chromium needs sockets that the Claude Code sandbox blocks, so run them
// outside it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
/** @import { Box, Node, Point, Side, Step, WindowSize } from "./browser.mjs" */
import {
	assertNoErrorsDuring,
	atWindowSize,
	click,
	evaluate,
	openJourneyTabOnSettledCanvas,
	pageData,
	sampleEdgePaths,
	showGraphWithNothingSelected,
	startBrowser,
	stopBrowser,
} from "./browser.mjs";

/** @typedef {{ name: string, step: number, expression: string }} Moment */
/** @typedef {{ canvas: Box, dock: Box, cards: Record<string, Box>, labels: Record<string, Box>, labelBoxes: Box[], lines: Record<string, Point[]>, viewBox: WindowSize, scale: number }} JourneyGeometry */
/** @typedef {Omit<JourneyGeometry, "lines"> & { matrices: Record<string, Matrix> }} PageGeometry */
/** @typedef {{ journey: number, step: number, description: string, geometry: JourneyGeometry, whole?: JourneyGeometry }} MomentCheck */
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
// step dot. Each moment has a `name`, the `step` the change ends on and the page `expression` that makes it.
/**
 * @param {number} journey
 * @param {number} stepCount
 */
function journeyMoments(journey, stepCount) {
	/** @type {Moment[]} */
	const moments = [];
	const add = (/** @type {string} */ name, /** @type {number} */ step, /** @type {string} */ expression) =>
		moments.push({ name, step, expression });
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

/** @type {Promise<Map<string, Point[]>> | undefined} */
let sampledEdgeLines;
// The map from each drawn edge's id to its points in map px, one every 2 px along its path, sampled once for the whole
// file. An edge's points do not change with the window or the step, so one sampling serves every test.
function edgeLines() {
	sampledEdgeLines ??= sampleEdgePaths().then((edges) => new Map(edges.map(({ id, points }) => [id, points])));
	return sampledEdgeLines;
}

// The page source of a function that takes a step's `nodes` and `edges` and returns the screen rectangles of the
// canvas, the journey dock, the step's cards and the labels of its edges, keyed by id, the boxes of those labels in map
// px in the order of the step's edges, the screen matrix of each of the step's edge paths, the width and height of the
// map's viewBox and the scale of the viewport's transform. The page fits synchronously on each step change and tab
// change, so the tests run a whole sequence of changes and reads in one call into the page.
const STEP_GEOMETRY = `({ nodes, edges }) => {
	const rect = (element) => {
		const { left, top, right, bottom } = element.getBoundingClientRect();
		return { left, top, right, bottom };
	};
	const svg = document.getElementById("graphSvg");
	const cards = {};
	for (const id of nodes) {
		cards[id] = rect(document.querySelector('#nodesLayer .node-group[data-id="' + id + '"]'));
	}
	const labels = {};
	const labelBoxes = [];
	const matrices = {};
	for (const id of edges) {
		const label = document.querySelector('.edge-label-group[data-id="' + id + '"]');
		labels[id] = rect(label);
		const { x, y, width, height } = label.getBBox();
		labelBoxes.push({ left: x, top: y, right: x + width, bottom: y + height });
		const path = document.querySelector('#edgesLayer .edge-group[data-id="' + id + '"] .edge-path');
		const { a, b, c, d, e, f } = path.getScreenCTM();
		matrices[id] = { a, b, c, d, e, f };
	}
	return {
		canvas: rect(svg),
		dock: rect(document.getElementById("journeyDock")),
		cards,
		labels,
		labelBoxes,
		matrices,
		viewBox: { width: svg.viewBox.baseVal.width, height: svg.viewBox.baseVal.height },
		scale: Number(document.getElementById("viewport").getAttribute("transform").match(/scale\\(([\\d.]+)\\)/)[1]),
	};
}`;

// The STEP_GEOMETRY result `page` with the screen points of each of the step's edge lines in place of the matrices:
// the map points in `sampledLines`, mapped to the screen by the screen matrix that the page reports for each edge path.
/**
 * @param {PageGeometry} page
 * @param {Map<string, Point[]>} sampledLines
 * @returns {JourneyGeometry}
 */
function withScreenLines({ matrices, ...geometry }, sampledLines) {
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

// The geometry of the step `step` as the page shows it now.
/**
 * @param {Step} step
 * @param {Map<string, Point[]>} sampledLines
 */
async function journeyGeometry(step, sampledLines) {
	return withScreenLines(await evaluate(`(${STEP_GEOMETRY})(${JSON.stringify(step)})`), sampledLines);
}

// Runs every journey's moments at each of the window `sizes`, all moments of one size in one call into the page, and
// then calls `check` for each moment with the journey and step indexes, a description of the moment and the geometry
// of the step's items. With `withDockHidden` set, the page also fits each moment's step again on the whole canvas: it
// hides the dock, clicks the dot of the step, reads the geometry as `whole` and shows the dock. `sampledLines` is the
// edgeLines() map that the geometry reads its edge lines from.
/**
 * @param {WindowSize[]} sizes
 * @param {Map<string, Point[]>} sampledLines
 * @param {(moment: MomentCheck) => unknown} check
 * @param {boolean} [withDockHidden]
 */
async function checkJourneyMoments(sizes, sampledLines, check, withDockHidden = false) {
	const moments = pageData.JOURNEYS.flatMap(({ steps }, journey) =>
		journeyMoments(journey, steps.length).map((moment) => ({ ...moment, journey })),
	);
	const steps = pageData.JOURNEYS.map(({ steps }) => steps.map(({ nodes, edges }) => ({ nodes, edges })));
	for (const { width, height } of sizes) {
		await atWindowSize(width, height, async () => {
			await openJourneyTabOnSettledCanvas();
			/** @type {{ fitted: PageGeometry, whole?: PageGeometry }[]} */
			const measured = await evaluate(`(() => {
				const geometry = ${STEP_GEOMETRY};
				const steps = ${JSON.stringify(steps)};
				const dock = document.getElementById("journeyDock");
				const acts = [${moments.map(({ expression }) => `() => ${expression}`).join(",\n")}];
				return ${JSON.stringify(moments.map(({ journey, step }) => ({ journey, step })))}.map(({ journey, step }, k) => {
					acts[k]();
					const fitted = geometry(steps[journey][step]);
					if (!${withDockHidden}) return { fitted };
					dock.classList.remove("visible");
					document.querySelectorAll("#stepDots .step-dot")[step].click();
					const whole = geometry(steps[journey][step]);
					dock.classList.add("visible");
					return { fitted, whole };
				});
			})()`);
			for (const [k, { journey, step, name }] of moments.entries()) {
				const { fitted, whole } = measured[k];
				await check({
					journey,
					step,
					description: `journey ${journey} at ${width} x ${height}, after ${name} to step ${step + 1}`,
					geometry: withScreenLines(fitted, sampledLines),
					whole: whole && withScreenLines(whole, sampledLines),
				});
			}
		});
	}
}

/**
 * @param {Box} a
 * @param {Box} b
 */
function overlap(a, b) {
	return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

test("where the window leaves no room beside the dock, a journey step change fits the whole canvas and reports no error", async () => {
	const sampledLines = await edgeLines();
	await assertNoErrorsDuring(() =>
		checkJourneyMoments(
			[{ width: 480, height: 493 }],
			sampledLines,
			({ description, geometry, whole }) => {
				const wholeCards = /** @type {JourneyGeometry} */ (whole).cards;
				for (const [id, card] of Object.entries(geometry.cards)) {
					for (const side of /** @type {Side[]} */ (["left", "top", "right", "bottom"])) {
						assert.ok(
							Math.abs(card[side] - wholeCards[id][side]) < 0.5,
							`${description}: the ${side} of card ${id} is ${card[side]}, not ${wholeCards[id][side]}`,
						);
					}
				}
			},
			true,
		),
	);
	await showGraphWithNothingSelected();
});

test("the Focus button returns the cards of a journey step to where the step change put them", async () => {
	const step = pageData.JOURNEYS[0].steps[1];
	const sampledLines = await edgeLines();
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
	const steps = pageData.JOURNEYS.flatMap(({ steps }, journey) =>
		steps.map(({ nodes, edges }, stepIndex) => ({ journey, stepIndex, step: { nodes, edges } })),
	);
	for (const { width, height } of JOURNEY_WINDOW_SIZES) {
		await atWindowSize(width, height, async () => {
			await openJourneyTabOnSettledCanvas();
			/** @type {{ journey: number, stepIndex: number, fitted: Record<string, Box>, zoomed: Record<string, Box>, reopened: Record<string, Box> }[]} */
			const changes = await evaluate(`(() => {
				const cards = (step) => (${STEP_GEOMETRY})(step).cards;
				const click = (selector) => document.querySelector(selector).click();
				return ${JSON.stringify(steps)}.map(({ journey, stepIndex, step }) => {
					click("#journeyTabs .journey-pill:nth-child(" + (journey + 1) + ")");
					click("#stepDots .step-dot:nth-child(" + (stepIndex + 1) + ")");
					const fitted = cards(step);
					click('.nav-tab[data-view="graph"]');
					click("#zoomInBtn");
					const zoomed = cards(step);
					click('.nav-tab[data-view="journey"]');
					return { journey, stepIndex, fitted, zoomed, reopened: cards(step) };
				});
			})()`);
			for (const { journey, stepIndex, fitted, zoomed, reopened } of changes) {
				assert.notDeepEqual(zoomed, fitted, "the zoom button moved no card");
				assert.deepEqual(reopened, fitted, `journey ${journey}, step ${stepIndex + 1} at ${width} x ${height}`);
			}
		});
	}
	await showGraphWithNothingSelected();
});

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
	const sampledLines = await edgeLines();
	// 780 x 493 leaves room only right of the dock, 600 x 900 favors the rectangle below it and 780 x 800 leaves both
	// rectangles room for a small step, which both cap.
	const sizes = [...JOURNEY_WINDOW_SIZES, { width: 600, height: 900 }, { width: 780, height: 800 }];
	await checkJourneyMoments(sizes, sampledLines, ({ journey, step, description, geometry }) => {
		const stepData = pageData.JOURNEYS[journey].steps[step];
		const cards = stepData.nodes.map((id) => {
			const n = /** @type {Node} */ (pageData.NODES.find((node) => node.id === id));
			return { left: n.x, top: n.y, right: n.x + n.w, bottom: n.y + n.h };
		});
		const expected = expectedJourneyFit(geometry, {
			cards,
			labels: geometry.labelBoxes,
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
