// Smoke tests: load the page in headless Chromium and drive it through its own controls, over the Chrome
// DevTools Protocol. Chromium needs sockets that the Claude Code sandbox blocks, so run these outside it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
/** @import { Node, PageData, Step } from "./browser.mjs" */
import {
	PAGE_URL,
	click,
	devtools,
	evaluate,
	loadPage,
	loadPageCopy,
	mouse,
	pageData,
	pageErrors,
	showGraphWithNothingSelected,
	startBrowser,
	stopBrowser,
	valueAfterSettling,
} from "./browser.mjs";

/** @typedef {{ x: number, y: number }} Point */
/** @typedef {"left" | "right" | "top" | "bottom"} Side */
/** @typedef {"light" | "dark"} Theme */
/** @typedef {{ background: string, text: string, nodeColors: Record<string, string> }} ThemeColors */
/** @typedef {{ width: number, height: number }} WindowSize */
/** @typedef {{ name: string, step: number, act: () => Promise<unknown> }} Moment */
/** @typedef {{ canvas: Box, dock: Box, cards: Record<string, Box>, labels: Record<string, Box>, lines: Record<string, Point[]>, viewBox: WindowSize, scale: number }} JourneyGeometry */
/** @typedef {{ journey: number, step: number, description: string, geometry: JourneyGeometry }} MomentCheck */
/** @typedef {{ left: number, top: number, right: number, bottom: number }} Box */
/** @typedef {Box & { id: string, zone: string }} CardBox */
/** @typedef {{ id: string, from: string, to: string, points: Point[] }} SampledEdge */
/** @typedef {{ a: number, b: number, c: number, d: number, e: number, f: number }} Matrix */
/** @typedef {SampledEdge & { d: string }} EdgePolyline */
/** @typedef {{ id: string, center: Point, width: number, height: number, d: string }} LabelGeometry */
/** @typedef {{ id: string, street: string, lo: number, hi: number, lane: number }} LaneRun */

before(startBrowser);
after(stopBrowser);

// SVG elements have no click() method, so the canvas nodes get a dispatched click instead.
/** @param {string} selector */
function dispatchClick(selector) {
	return evaluate(
		`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent("click", { bubbles: true }))`,
	);
}

/**
 * @param {string} selector
 * @returns {Promise<string>}
 */
function text(selector) {
	return evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
}

async function badgeCounts() {
	const badge = await evaluate(`document.getElementById("statsBadge").textContent`);
	const [nodes, edges] = badge.match(/\d+/g).map(Number);
	return { nodes, edges };
}

/** @param {() => Promise<unknown>} action */
async function assertNoErrorsDuring(action) {
	const start = pageErrors.length;
	await action();
	assert.deepEqual(pageErrors.slice(start), [], "the page reported errors");
}

// Loads a copy of the page that runs the JavaScript statements `edit` on the data just before init(), and returns the
// errors the copy reported.
/** @param {string} edit */
async function loadPageWithData(edit) {
	return (await loadPageCopy(edit, "undefined")).errors;
}

test("page loads without errors", () => {
	assert.deepEqual(pageErrors, [], "the page reported errors while loading");
});

test("the page reports an edge from a node to itself", async () => {
	const [edge] = pageData.EDGES;
	const errors = await loadPageWithData(`EDGES[0].to = EDGES[0].from;`);
	const expected = `edge "${edge.id}" runs from node "${edge.from}" to itself`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

test("the page reports an edge whose id is not <from>-to-<to>", async () => {
	const [edge] = pageData.EDGES;
	const errors = await loadPageWithData(`EDGES[0].id = "renamed";`);
	const expected = `edge "renamed" runs from node "${edge.from}" to node "${edge.to}", so its id must be "${edge.from}-to-${edge.to}"`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

test("the page reports two edges sharing an id", async () => {
	const errors = await loadPageWithData(`EDGES.push({ ...EDGES[0] }, { ...EDGES[0] });`);
	const expected = `two edges share the id "${pageData.EDGES[0].id}"`;
	assert.deepEqual(
		errors.filter((e) => e.startsWith("two edges share the id ")),
		[expected],
	);
});

test("the page reports a node whose zone names no zone", async () => {
	const errors = await loadPageWithData(`NODES[0].zone = "z9";`);
	const expected = `node "${pageData.NODES[0].id}" names no zone "z9"`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

test("the page reports two nodes sharing a slot", async () => {
	const errors = await loadPageWithData(`Object.assign(NODES[1], { col: NODES[0].col, row: NODES[0].row });`);
	const [first, second] = pageData.NODES;
	const expected = `nodes "${first.id}" and "${second.id}" share a slot`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

// A node of the first zone added on the slot of another zone's first card makes the first zone's slots include it.
test("the page reports two zones whose slots overlap", async () => {
	const firstZone = pageData.ZONES[0].id;
	const other = pageData.NODES.find((n) => n.zone !== firstZone);
	const errors = await loadPageWithData(
		`NODES.push({ ...NODES[0], id: "added-node", zone: "${firstZone}", col: ${other.col}, row: ${other.row} });`,
	);
	const expected = `zones "${firstZone}" and "${other.zone}" share a slot`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

// Drawing an empty zone wrote NaN and Infinity into SVG attributes, and Chromium reported each one as an error.
test("the page reports a zone with no nodes and no other error", async () => {
	const errors = await loadPageWithData(`ZONES.push({ id: "empty", title: "EMPTY", sub: "no nodes" });`);
	assert.deepEqual(errors, [`zone "empty" has no nodes`]);
});

// Routing throws on an edge whose card is missing, so the data checks must run before it to name the renamed node.
test("the page reports a renamed node's old id in journey steps, even though its edges then throw", async () => {
	const id = pageData.JOURNEYS[0].steps[0].nodes[0];
	const errors = await loadPageWithData(`
		const node = nodeMap.get("${id}");
		nodeMap.delete("${id}");
		node.id = "${id}-renamed";
		nodeMap.set(node.id, node);
	`);
	const named = errors.filter((message) => message.endsWith(`names no node "${id}"`));
	assert.ok(named.length > 0, `no journey step names "${id}" among:\n${errors.join("\n")}`);
});

// A step that names an unknown card is a data error, which the page reports once. The step change must still fit and
// highlight the step's other cards.
test("a journey step that names an unknown card highlights its other cards and reports only the data error", async () => {
	const journey = pageData.JOURNEYS[0];
	const step = journey.steps[1];
	const { errors, value } = await loadPageCopy(
		`JOURNEYS[0].steps[1].nodes.push("nosuch");`,
		`(() => {
			document.querySelector('.nav-tab[data-view="journey"]').click();
			document.querySelectorAll("#stepDots .step-dot")[1].click();
			return [...document.querySelectorAll("#nodesLayer .node-group.journey-active")].map((g) => g.dataset.id).sort();
		})()`,
	);
	assert.deepEqual(errors, [`journey "${journey.name}" step "${step.title}" names no node "nosuch"`]);
	assert.deepEqual(value, [...step.nodes].sort());
});

// A findRoute that counts each route 1 cheaper than it is makes every round of rerouting change every route.
test("the page reports rerouting that stops with a route still changing", async () => {
	const errors = await loadPageWithData(`
		const realFindRoute = findRoute;
		findRoute = (...args) => {
			const route = realFindRoute(...args);
			return route && { ...route, cost: route.cost - 1 };
		};
	`);
	const ids = pageData.EDGES.map((edge) => `"${edge.id}"`).join(", ");
	assert.deepEqual(errors, [
		`rerouting stopped after ${pageData.REROUTE_ROUNDS} rounds with the routes of edges ${ids} still changing`,
	]);
});

test("each edge's detail names its claude-config source", () => {
	const source =
		/ \(claude-config (README\.md|CLAUDE\.global\.md|CLAUDE\.md|GLOSSARY\.md|settings\.snippet\.json|hooks\/commit-scan|shell\/claude-aliases\.sh|skills\/[a-z-]+\/SKILL\.md), \S[^()]*\)$/;
	const unsourced = pageData.EDGES.filter((edge) => !source.test(edge.detail)).map((edge) => edge.id);
	assert.deepEqual(unsourced, []);
});

test("canvas draws every node and edge counted in the stats badge", async () => {
	const { nodes, edges } = await badgeCounts();
	assert.ok(nodes > 0, "the stats badge counts no nodes");
	assert.equal(await evaluate(`document.querySelectorAll("#nodesLayer .node-group").length`), nodes);
	assert.equal(await evaluate(`document.querySelectorAll("#edgesLayer .edge-group").length`), edges);
});

test("every tab opens without errors", async () => {
	const views = await evaluate(`[...document.querySelectorAll(".nav-tab")].map((tab) => tab.dataset.view)`);
	assert.deepEqual(views, ["graph", "journey", "matrix", "markdown"]);
	for (const view of views) {
		await assertNoErrorsDuring(() => click(`.nav-tab[data-view="${view}"]`));
		assert.equal(await evaluate(`document.querySelector(".nav-tab.active").dataset.view`), view);
	}
});

test("relation matrix lists one row per edge", async () => {
	const { edges } = await badgeCounts();
	await click(`.nav-tab[data-view="matrix"]`);
	assert.equal(await evaluate(`document.querySelectorAll("#matrixBody tr").length`), edges);
});

test("workflow.md view holds the Mermaid diagram", async () => {
	await click(`.nav-tab[data-view="markdown"]`);
	assert.match(await evaluate(`document.getElementById("mdContent").textContent`), /```mermaid\nflowchart TB/);
});

test("every step of every journey renders without errors", async () => {
	await click(`.nav-tab[data-view="journey"]`);
	const journeyCount = await evaluate(`document.querySelectorAll("#journeyTabs .journey-pill").length`);
	assert.ok(journeyCount > 0, "the journey dock shows no journeys");

	for (let journey = 0; journey < journeyCount; journey++) {
		await assertNoErrorsDuring(() =>
			evaluate(`document.querySelectorAll("#journeyTabs .journey-pill")[${journey}].click()`),
		);
		const stepCounter = await evaluate(`document.getElementById("journeyStepNum").textContent`);
		const stepTotal = Number(stepCounter.match(/\/ (\d+)/)[1]);

		for (let step = 1; step <= stepTotal; step++) {
			assert.equal(
				await evaluate(`document.getElementById("journeyStepNum").textContent`),
				`STEP ${step} / ${stepTotal}`,
			);
			await assertNoErrorsDuring(() => click("#focusStepBtn"));
			if (step < stepTotal) await assertNoErrorsDuring(() => click("#nextStepBtn"));
		}
	}
});

test("clicking a node shows it in the inspector", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const node = `#nodesLayer .node-group`;
	await assertNoErrorsDuring(() => dispatchClick(node));
	assert.equal(await text("#inspTitle"), await text(`${node} .node-title`));
});

test("clicking a relation chip shows the node at its other end", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	await assertNoErrorsDuring(() => dispatchClick(`#nodesLayer .node-group`));
	const target = await text("#inspBody .rel-chip .rel-chip-target");
	await assertNoErrorsDuring(() => click("#inspBody .rel-chip"));
	assert.equal(await text("#inspTitle"), target.replace(/^[→←] /, ""));
});

test("Escape restores the overview inspector", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const node = `#nodesLayer .node-group`;
	await assertNoErrorsDuring(() => dispatchClick(node));
	assert.equal(await text("#inspTitle"), await text(`${node} .node-title`), "the node click selected nothing");
	await assertNoErrorsDuring(() =>
		evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`),
	);
	assert.equal(await text("#inspTitle"), "claude-config: workflow and configuration, at commit 68c1fcc");
});

// The stylesheet's @media rule that positions `.inspector` over the canvas gives the breakpoint, so the test pins both
// sides of it without a width of its own.
test("Escape closes the inspector at the stylesheet's breakpoint width and not 1 px wider", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const breakpoint = await evaluate(`(() => {
		for (const sheet of document.styleSheets) {
			for (const rule of sheet.cssRules) {
				if (rule instanceof CSSMediaRule && [...rule.cssRules].some((inner) => inner.selectorText === ".inspector"))
					return Number(rule.conditionText.match(/max-width:\\s*(\\d+)px/)[1]);
			}
		}
	})()`);
	assert.ok(breakpoint > 0, "no media rule with .inspector gives a max-width");
	const height = await evaluate(`innerHeight`);
	const overviewTitle = "claude-config: workflow and configuration, at commit 68c1fcc";
	for (const [width, inspectorCloses] of [
		[breakpoint, true],
		[breakpoint + 1, false],
	]) {
		await atWindowSize(width, height, async () => {
			await dispatchClick(`#nodesLayer .node-group`);
			await evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
			assert.equal(await text("#inspTitle"), overviewTitle, `Escape at ${width} px did not show the overview`);
			assert.equal(
				await evaluate(`document.getElementById("inspector").classList.contains("collapsed")`),
				inspectorCloses,
				`Escape at ${width} px ${inspectorCloses ? "left the inspector open" : "closed the inspector"}`,
			);
		});
	}
});

test("a matrix node button opens the full graph with that node selected", async () => {
	await click(`.nav-tab[data-view="matrix"]`);
	const nodeTitle = await text("#matrixBody .matrix-node-btn");
	await assertNoErrorsDuring(() => click("#matrixBody .matrix-node-btn"));
	assert.equal(await evaluate(`document.querySelector(".nav-tab.active").dataset.view`), "graph");
	assert.equal(await text("#inspTitle"), nodeTitle);
});

// Counts the edge labels the user can see: rendered (no display:none on the label or an ancestor) and fully opaque.
/** @param {unknown} expected */
function visibleEdgeLabelCount(expected) {
	return valueAfterSettling(
		`[...document.querySelectorAll("#graphSvg .edge-label-group")].filter(
			(g) => g.getClientRects().length > 0 && getComputedStyle(g).opacity === "1",
		).length`,
		expected,
	);
}

test("edge labels paint above every node card", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const labelsAboveCards = await evaluate(`(() => {
		const labels = [...document.querySelectorAll("#graphSvg .edge-label-group")];
		const cards = [...document.querySelectorAll("#graphSvg .node-group")];
		return labels.every((label) =>
			cards.every((card) => card.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING),
		);
	})()`);
	assert.equal(labelsAboveCards, true);
});

// Returns each node card's id, zone and rectangle as drawn, in SVG coordinates.
/** @returns {Promise<CardBox[]>} */
function cardBoxes() {
	return evaluate(`[...document.querySelectorAll("#nodesLayer .node-group")].map((group) => {
		const [x, y] = group.getAttribute("transform").match(/-?[0-9.]+/g).map(Number);
		const box = group.querySelector(".node-card").getBBox();
		return { id: group.dataset.id, zone: group.dataset.zone, left: x + box.x, top: y + box.y, right: x + box.x + box.width, bottom: y + box.y + box.height };
	})`);
}

/**
 * @param {Point} point
 * @param {Box} card
 */
function strictlyInside(point, card) {
	return point.x > card.left && point.x < card.right && point.y > card.top && point.y < card.bottom;
}

// Tests each card's four corners, 1 px inside the card, and its center against each zone outline's fill.
test("each zone outline encloses every card of its zone and no card of another zone", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const misplaced = await evaluate(`(() => {
		const svg = document.getElementById("graphSvg");
		const outlines = [...document.querySelectorAll("#zonesLayer .zone-group")].map((group) => ({
			zone: group.dataset.id,
			path: group.querySelector(".zone-rect"),
		}));
		const found = [];
		for (const card of document.querySelectorAll("#nodesLayer .node-group")) {
			const [x, y] = card.getAttribute("transform").match(/-?[0-9.]+/g).map(Number);
			const { width, height } = card.querySelector(".node-card").getBBox();
			const points = [
				[x + 1, y + 1],
				[x + width - 1, y + 1],
				[x + 1, y + height - 1],
				[x + width - 1, y + height - 1],
				[x + width / 2, y + height / 2],
			].map(([px, py]) => Object.assign(svg.createSVGPoint(), { x: px, y: py }));
			for (const { zone, path } of outlines) {
				const inside = points.filter((point) => path?.isPointInFill(point)).length;
				const own = zone === card.dataset.zone;
				if (own && inside < points.length) found.push(card.dataset.id + " outside " + zone);
				if (!own && inside > 0) found.push(card.dataset.id + " inside " + zone);
			}
		}
		return { zones: outlines.length, found };
	})()`);
	assert.deepEqual(misplaced, { zones: pageData.ZONES.length, found: [] });
});

test("every card lies inside the viewBox", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const view = await evaluate(`(({ x, y, width, height }) => ({ x, y, width, height }))(
		document.getElementById("graphSvg").viewBox.baseVal,
	)`);
	const outside = (await cardBoxes()).filter(
		(card) =>
			card.left < view.x || card.top < view.y || card.right > view.x + view.width || card.bottom > view.y + view.height,
	);
	assert.deepEqual(
		outside.map((card) => card.id),
		[],
	);
});

// ---- The layout on the map of streets ----------------------------------------------------------------------------

// The number of map columns and map rows that the page's nodes fill.
function mapSize() {
	return {
		columns: Math.max(...pageData.NODES.map((node) => node.col + 1)),
		rows: Math.max(...pageData.NODES.map((node) => node.row + 1)),
	};
}

test("every card shares one size of at least 360 by 120 px", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = await cardBoxes();
	assert.equal(cards.length, pageData.NODES.length);
	const sizes = new Set(cards.map((card) => `${card.right - card.left} x ${card.bottom - card.top}`));
	assert.equal(sizes.size, 1, `cards have the sizes ${[...sizes].join(", ")}`);
	const [width, height] = [...sizes][0].split(" x ").map(Number);
	assert.ok(width >= 360 && height >= 120, `cards are ${width} x ${height} px`);
});

test("cards in one map column share their left, center and right lines, and cards in one map row their top, center and bottom lines", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = new Map((await cardBoxes()).map((card) => [card.id, card]));
	const lines = (/** @type {CardBox} */ card) => ({
		left: card.left,
		right: card.right,
		top: card.top,
		bottom: card.bottom,
		centerX: (card.left + card.right) / 2,
		centerY: (card.top + card.bottom) / 2,
	});
	const lineSets = new Map();
	const addLine = (/** @type {string} */ key, /** @type {number} */ value) =>
		lineSets.set(key, (lineSets.get(key) ?? new Set()).add(value));
	for (const { id, col, row } of pageData.NODES) {
		const box = lines(cards.get(id));
		addLine(`column ${col} left`, box.left);
		addLine(`column ${col} right`, box.right);
		addLine(`column ${col} center`, box.centerX);
		addLine(`row ${row} top`, box.top);
		addLine(`row ${row} center`, box.centerY);
		addLine(`row ${row} bottom`, box.bottom);
	}
	const apart = [...lineSets].filter(([, values]) => values.size > 1).map(([key]) => key);
	assert.deepEqual(apart, []);
	// The columns and the rows follow each other, with a channel between them.
	const edge = (/** @type {string} */ key) => [...lineSets.get(key)][0];
	const { columns, rows } = mapSize();
	for (let col = 0; col < columns - 1; col++) {
		if (lineSets.has(`column ${col + 1} left`) && lineSets.has(`column ${col} right`)) {
			assert.ok(edge(`column ${col} right`) < edge(`column ${col + 1} left`), `column ${col} meets column ${col + 1}`);
		}
	}
	for (let row = 0; row < rows - 1; row++) {
		assert.ok(edge(`row ${row} bottom`) < edge(`row ${row + 1} top`), `row ${row} meets row ${row + 1}`);
	}
});

test("each zone's title and subtitle lie inside its outline", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const outside = await evaluate(`[...document.querySelectorAll("#zonesLayer .zone-group")].flatMap((group) => {
		const outline = group.querySelector(".zone-rect").getBBox();
		return [".zone-title", ".zone-sub"]
			.filter((selector) => {
				const box = group.querySelector(selector).getBBox();
				return (
					box.x < outline.x ||
					box.y < outline.y ||
					box.x + box.width > outline.x + outline.width ||
					box.y + box.height > outline.y + outline.height
				);
			})
			.map((selector) => group.dataset.id + " " + selector);
	})`);
	assert.deepEqual(outside, []);
});

// A zone's title and subtitle block only the left and center streets of the zone's first card column. So they wrap to
// end before that column's right street, and the title row grows so that they stay above the zone's cards. This
// expression lists, on a page, each title or subtitle that does not.
const ZONE_TEXTS_OUT_OF_PLACE = `[...document.querySelectorAll("#zonesLayer .zone-group")].flatMap((group) => {
	const cards = [...document.querySelectorAll('#nodesLayer .node-group[data-zone="' + group.dataset.id + '"]')].map((node) => {
		const [x, y] = node.getAttribute("transform").match(/-?[0-9.]+/g).map(Number);
		const box = node.querySelector(".node-card").getBBox();
		return { left: x + box.x, top: y + box.y, right: x + box.x + box.width };
	});
	const firstLeft = Math.min(...cards.map((card) => card.left));
	const columnRight = cards.find((card) => card.left === firstLeft).right;
	const cardsTop = Math.min(...cards.map((card) => card.top));
	return [...group.querySelectorAll(".zone-title, .zone-sub")].flatMap((text) => {
		const box = text.getBBox();
		const name = group.dataset.id + " " + text.getAttribute("class");
		return [
			...(box.x + box.width >= columnRight ? [name + " ends at x " + Math.round(box.x + box.width) + ", past " + columnRight] : []),
			...(box.y + box.height >= cardsTop ? [name + " ends at y " + Math.round(box.y + box.height) + ", below " + cardsTop] : []),
		];
	});
})`;

test("each zone's title and subtitle end before the right street of its first card column and above its cards", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	assert.deepEqual(await evaluate(ZONE_TEXTS_OUT_OF_PLACE), []);
});

test("a zone's title row grows so that a subtitle of several lines stays above its cards", async () => {
	const { errors, value } = await loadPageCopy(
		`ZONES[0].sub = [ZONES[0].sub, ZONES[0].sub, ZONES[0].sub].join(" ");`,
		ZONE_TEXTS_OUT_OF_PLACE,
	);
	assert.deepEqual(errors, []);
	assert.deepEqual(value, []);
});

// Returns each zone's id and its outline's rectangle as drawn.
/** @returns {Promise<(Box & { id: string })[]>} */
function zoneBoxes() {
	return evaluate(`[...document.querySelectorAll("#zonesLayer .zone-group")].map((group) => {
		const { x, y, width, height } = group.querySelector(".zone-rect").getBBox();
		return { id: group.dataset.id, left: x, top: y, right: x + width, bottom: y + height };
	})`);
}

test("an edge between two cards of one zone stays inside that zone's outline", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const zoneOf = new Map((await cardBoxes()).map((card) => [card.id, card.zone]));
	const outlines = new Map((await zoneBoxes()).map((zone) => [zone.id, zone]));
	const outside = [];
	for (const { id, from, to, points } of await sampleEdgePaths()) {
		const zone = zoneOf.get(from);
		if (zone === zoneOf.get(to) && points.some((point) => !strictlyInside(point, outlines.get(zone)))) outside.push(id);
	}
	assert.deepEqual(outside, []);
});

test("no edge passes through a zone other than its cards' zones", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const zoneOf = new Map((await cardBoxes()).map((card) => [card.id, card.zone]));
	const zones = await zoneBoxes();
	const through = [];
	for (const { id, from, to, points } of await sampleEdgePaths()) {
		for (const zone of zones) {
			if (zone.id === zoneOf.get(from) || zone.id === zoneOf.get(to)) continue;
			if (points.some((point) => strictlyInside(point, zone))) through.push(`${id} through ${zone.id}`);
		}
	}
	assert.deepEqual(through, []);
});

test("no edge label overlaps a node card", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = await cardBoxes();
	const labels = await evaluate(`[...document.querySelectorAll("#edgeLabelsLayer .edge-label-group")].map((label) => {
		const { x, y, width, height } = label.querySelector(".edge-label-bg").getBBox();
		return { id: label.dataset.id, x, y, width, height };
	})`);
	const overlaps = [];
	for (const box of labels) {
		for (const card of cards) {
			const overlap =
				box.x < card.right && box.x + box.width > card.left && box.y < card.bottom && box.y + box.height > card.top;
			if (overlap) overlaps.push(`${box.id} over ${card.id}`);
		}
	}
	assert.deepEqual(overlaps, []);
});

// Returns each drawn edge's id, its two cards and a point every 2 px along its path.
/** @returns {Promise<SampledEdge[]>} */
function sampleEdgePaths() {
	return evaluate(`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => {
		const path = group.querySelector(".edge-path");
		const length = path.getTotalLength();
		const points = [];
		for (let at = 0; at <= length; at += 2) {
			const { x, y } = path.getPointAtLength(at);
			points.push({ x, y });
		}
		return { id: group.dataset.id, from: group.dataset.from, to: group.dataset.to, points };
	})`);
}

test("no edge passes under a card other than its own two", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = await cardBoxes();
	const edges = await sampleEdgePaths();
	const crossings = new Set();
	for (const { id, from, to, points } of edges) {
		for (const card of cards) {
			if (card.id === from || card.id === to) continue;
			if (points.some((point) => strictlyInside(point, card))) crossings.add(`${id} under ${card.id}`);
		}
	}
	assert.deepEqual([...crossings], []);
});

// Two corners less than twice the corner radius apart overlap their arcs, and the path draws a short line backwards
// between them.
test("no two neighbouring corners of an edge lie closer than twice the corner radius", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const close = [];
	for (const { id, d, points } of await edgePolylines()) {
		const radius = Number(d.match(/A ([\d.]+)/)?.[1]);
		const corners = points.slice(1, -1);
		for (let i = 1; i < corners.length; i++) {
			const gap = Math.hypot(corners[i].x - corners[i - 1].x, corners[i].y - corners[i - 1].y);
			if (gap < 2 * radius) close.push(`${id} corners ${gap} px apart`);
		}
	}
	assert.deepEqual(close, []);
});

// Each straight run between two points of portsAndCorners() lies on a lane. The lanes of one street lie LANE apart, the
// ports on a card side are lanes of its center line, and neighbouring lines keep at least LANE between their lanes. So
// two parallel runs of two edges that overlap along their axis lie at least LANE apart.
test("two edges that run side by side lie at least LANE apart", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const runs = (await edgePolylines()).flatMap(({ id, points }) =>
		points.slice(1).map((to, i) => ({ id, from: points[i], to })),
	);
	/** @typedef {(typeof runs)[number]} Run */
	const vertical = (/** @type {Run} */ run) => run.from.x === run.to.x;
	const span = (/** @type {Run} */ run, /** @type {"x" | "y"} */ axis) =>
		[run.from[axis], run.to[axis]].sort((p, q) => p - q);
	const close = new Set();
	for (const [i, a] of runs.entries()) {
		for (const b of runs.slice(i + 1)) {
			if (a.id === b.id || vertical(a) !== vertical(b)) continue;
			const [along, across] = vertical(a) ? /** @type {const} */ (["y", "x"]) : /** @type {const} */ (["x", "y"]);
			const [[aLo, aHi], [bLo, bHi]] = [span(a, along), span(b, along)];
			const gap = Math.abs(a.from[across] - b.from[across]);
			if (Math.min(aHi, bHi) > Math.max(aLo, bLo) && gap < pageData.LANE)
				close.add(`${a.id} with ${b.id} ${gap} px apart`);
		}
	}
	assert.deepEqual([...close], []);
});

// The line through a drawn path's ports and corners, given its `d`: its first port, each corner where the path's two
// straight runs would meet, and its last port. Each corner is drawn as a quarter circle "A r r 0 0 sweep x y" from the
// point r before the corner to the point r after it. A corner shares its y with the arc's start and its x with the
// arc's end when the path turns from a horizontal run, and the other way round from a vertical run. It turns from a
// horizontal run exactly when the sweep flag is 1 (clockwise) and the arc's x and y change with the same sign, or the
// flag is 0 and they change with opposite signs.
/**
 * @param {string} d
 * @returns {Point[]}
 */
function portsAndCorners(d) {
	const commands = [...d.matchAll(/([MLA])([^MLA]*)/g)].map(([, command, args]) => {
		const numbers = args.trim().split(/[ ,]+/).map(Number);
		return { command, numbers, x: numbers[numbers.length - 2], y: numbers[numbers.length - 1] };
	});
	/** @type {Point[]} */
	const corners = [];
	commands.forEach(({ command, numbers, x, y }, i) => {
		if (command !== "A") return;
		const start = commands[i - 1];
		const fromHorizontal = (numbers[4] === 1) === (x - start.x) * (y - start.y) > 0;
		corners.push(fromHorizontal ? { x, y: start.y } : { x: start.x, y });
	});
	const [first, last] = [commands[0], commands[commands.length - 1]];
	return [{ x: first.x, y: first.y }, ...corners, { x: last.x, y: last.y }];
}

// Returns each drawn edge's id, its two cards, its path's `d` and the points of portsAndCorners(d).
/** @returns {Promise<EdgePolyline[]>} */
async function edgePolylines() {
	/** @type {{ id: string, from: string, to: string, d: string }[]} */
	const paths = await evaluate(`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => ({
		id: group.dataset.id,
		from: group.dataset.from,
		to: group.dataset.to,
		d: group.querySelector(".edge-path").getAttribute("d"),
	}))`);
	return paths.map((path) => ({ ...path, points: portsAndCorners(path.d) }));
}

// The points where two polylines cross: where a segment of each passes from one side of a segment of the other to its
// other side. Two polylines that only touch, at a corner or along a shared stretch, do not cross there.
/**
 * @param {Point[]} a
 * @param {Point[]} b
 * @returns {Point[]}
 */
function crossingPoints(a, b) {
	const side = (/** @type {Point} */ p, /** @type {Point} */ q, /** @type {Point} */ r) =>
		Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
	const found = [];
	for (let i = 0; i + 1 < a.length; i++) {
		for (let j = 0; j + 1 < b.length; j++) {
			const [p, q, r, s] = [a[i], a[i + 1], b[j], b[j + 1]];
			if (side(p, q, r) * side(p, q, s) >= 0 || side(r, s, p) * side(r, s, q) >= 0) continue;
			const t =
				((r.x - p.x) * (s.y - r.y) - (r.y - p.y) * (s.x - r.x)) /
				((q.x - p.x) * (s.y - r.y) - (q.y - p.y) * (s.x - r.x));
			found.push({ x: p.x + t * (q.x - p.x), y: p.y + t * (q.y - p.y) });
		}
	}
	return found;
}

// The crossings are counted on the lines through each edge's ports and corners. A corner's arc cuts at most
// CORNER_RADIUS (10 px) into its turn, and no other edge comes within LANE (12 px) of the corner, so the drawn paths
// cross as often as these lines.
test("no two edges that share a card cross more than once", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const edges = await edgePolylines();
	const twice = [];
	for (const [i, a] of edges.entries()) {
		for (const b of edges.slice(i + 1)) {
			// Only edges that share a card keep their crossings to one: the routes of the others do not order their lanes.
			if (![a.from, a.to].some((card) => card === b.from || card === b.to)) continue;
			if (crossingPoints(a.points, b.points).length > 1) twice.push(`${a.id} with ${b.id}`);
		}
	}
	assert.deepEqual(twice, []);
});

// Every run lies on the lowest lane that keeps it above the runs it overlaps or touches. So a run on a lane above 0 has
// a run on the lane below it that overlaps or touches it, or one of the runs that share its lane with it, as two runs
// do at a corner. Otherwise a lane lies empty under it, and the run could drop into it. The data-lanes attribute of
// each edge lists its runs as street, stretch along the street and lane, for example "v12:9-22:2".
test("no run lies above an empty lane", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	/** @type {{ id: string, lanes: string }[]} */
	const lists = await evaluate(
		`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => ({ id: group.dataset.id, lanes: group.dataset.lanes }))`,
	);
	const runs = lists.flatMap(({ id, lanes }) =>
		lanes.split(" ").map((run) => {
			const [, street, lo, hi, lane] = run
				.match(/^(\w+):(\d+)-(\d+):(\d+)$/)
				.map((part, i) => (i < 2 ? part : Number(part)));
			// The map turns every capture after the first two into a number.
			return /** @type {LaneRun} */ ({ id, street, lo, hi, lane });
		}),
	);
	const meet = (/** @type {LaneRun} */ a, /** @type {LaneRun} */ b) => a.lo <= b.hi && b.lo <= a.hi;
	const floating = [];
	for (const run of runs) {
		if (run.lane === 0) continue;
		const street = runs.filter((other) => other.street === run.street);
		const group = street.filter((other) => other.lane === run.lane && (other === run || meet(run, other)));
		if (!street.some((other) => other.lane === run.lane - 1 && group.some((member) => meet(member, other))))
			floating.push(`${run.id} on ${run.street}:${run.lo}-${run.hi} at lane ${run.lane}`);
	}
	assert.deepEqual(floating, []);
});

// Each end of an edge lies on the border of its card.
test("every edge starts and ends on the border of its card, within 1 px", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = new Map((await cardBoxes()).map((card) => [card.id, card]));
	const distanceToBorder = (/** @type {Box} */ card, /** @type {Point} */ { x, y }) => {
		const inside = Math.min(x - card.left, card.right - x, y - card.top, card.bottom - y);
		if (inside >= 0) return inside;
		return Math.hypot(Math.max(card.left - x, 0, x - card.right), Math.max(card.top - y, 0, y - card.bottom));
	};
	const off = [];
	for (const { id, from, to, points } of await edgePolylines()) {
		if (distanceToBorder(cards.get(from), points[0]) > 1) off.push(`${id} starts off ${from}`);
		if (distanceToBorder(cards.get(to), points[points.length - 1]) > 1) off.push(`${id} ends off ${to}`);
	}
	assert.deepEqual(off, []);
});

test("no two edges share an end point on a card", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const ends = await evaluate(`[...document.querySelectorAll("#edgesLayer .edge-group")].flatMap((group) => {
		const path = group.querySelector(".edge-path");
		return [0, path.getTotalLength()].map((at) => {
			const { x, y } = path.getPointAtLength(at);
			return { id: group.dataset.id, x, y };
		});
	})`);
	const shared = [];
	for (const [i, a] of ends.entries()) {
		for (const b of ends.slice(i + 1)) {
			if (Math.hypot(a.x - b.x, a.y - b.y) <= 1) shared.push(`${a.id} with ${b.id}`);
		}
	}
	assert.deepEqual(shared, []);
});

test("no edge passes over a zone's title or subtitle", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const texts =
		await evaluate(`[...document.querySelectorAll("#zonesLayer .zone-title, #zonesLayer .zone-sub")].map((text) => {
		const { x, y, width, height } = text.getBBox();
		return { id: text.closest(".zone-group").dataset.id + " " + text.getAttribute("class"), left: x, top: y, right: x + width, bottom: y + height };
	})`);
	const edges = await sampleEdgePaths();
	const over = new Set();
	for (const { id, points } of edges) {
		for (const text of texts) {
			if (points.some((point) => strictlyInside(point, text))) over.add(`${id} over ${text.id}`);
		}
	}
	assert.deepEqual([...over], []);
});

// An edge runs straight for at least MIN_PORT_RUN from a card to its first corner and from its last corner to a card, so
// that the arrowhead sits on a straight run. An edge drawn as one straight run has no corner.
test("each edge's first and last corner lie at least MIN_PORT_RUN from its card", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const distance = (/** @type {Point} */ p, /** @type {Point} */ q) => Math.hypot(q.x - p.x, q.y - p.y);
	const short = [];
	for (const { id, points } of await edgePolylines()) {
		if (points.length < 3) continue;
		const last = points.length - 1;
		if (distance(points[0], points[1]) < pageData.MIN_PORT_RUN) short.push(`${id} leaves`);
		if (distance(points[last - 1], points[last]) < pageData.MIN_PORT_RUN) short.push(`${id} enters`);
	}
	assert.deepEqual(short, []);
});

test("no two edge labels overlap", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const overlaps = await evaluate(`(() => {
		const boxes = [...document.querySelectorAll("#edgeLabelsLayer .edge-label-group")].map((label) => ({
			id: label.dataset.id,
			box: label.querySelector(".edge-label-bg").getBBox(),
		}));
		const found = [];
		for (const [i, a] of boxes.entries()) {
			for (const b of boxes.slice(i + 1)) {
				const overlaps =
					a.box.x < b.box.x + b.box.width &&
					a.box.x + a.box.width > b.box.x &&
					a.box.y < b.box.y + b.box.height &&
					a.box.y + a.box.height > b.box.y;
				if (overlaps) found.push(a.id + " over " + b.id);
			}
		}
		return found;
	})()`);
	assert.deepEqual(overlaps, []);
});

// An expression that gives each edge label's id, center and size, and the `d` of its edge's drawn path.
const EDGE_LABELS = `[...document.querySelectorAll("#edgeLabelsLayer .edge-label-group")].map((label) => {
	const { x, y, width, height } = label.querySelector(".edge-label-bg").getBBox();
	const path = document.querySelector('#edgesLayer .edge-group[data-id="' + label.dataset.id + '"] .edge-path');
	return { id: label.dataset.id, center: { x: x + width / 2, y: y + height / 2 }, width, height, d: path.getAttribute("d") };
})`;

// True when a label of EDGE_LABELS lies on a straight stretch of its own edge: its center is on one straight piece of
// the path and the label's length along that piece, its width on a horizontal piece and its height on a vertical one,
// lies inside it.
/** @param {LabelGeometry} label */
function onStraightStretch({ center, width, height, d }) {
	const points = [...d.matchAll(/([MLA])([^MLA]*)/g)].map(([, command, args]) => {
		const [x, y] = args.trim().split(/[ ,]+/).slice(-2).map(Number);
		return { command, x, y };
	});
	return points.some((end, i) => {
		if (end.command !== "L") return false;
		const start = points[i - 1];
		const horizontal = start.y === end.y;
		const [along, across, half] = horizontal ? [center.x, center.y, width / 2] : [center.y, center.x, height / 2];
		const [from, to] = horizontal ? [start.x, end.x] : [start.y, end.y];
		const line = horizontal ? start.y : start.x;
		return (
			Math.abs(across - line) < 1 &&
			along - half >= Math.min(from, to) - 0.5 &&
			along + half <= Math.max(from, to) + 0.5
		);
	});
}

test("each edge label lies on a straight stretch of its own edge", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	/** @type {LabelGeometry[]} */
	const labels = await evaluate(EDGE_LABELS);
	const off = labels.filter((label) => !onStraightStretch(label)).map((label) => label.id);
	assert.deepEqual(off, []);
});

// Two cards of one zone with an edge each way that sit, or can sit, side by side in one map row: the ids of the two
// edges, the id of the card to move and the slot it moves to. A pair that already sits side by side comes first, with
// no card to move and no slot. Otherwise the second card moves into an empty slot of its zone beside the first card.
/** @param {Pick<PageData, "NODES" | "EDGES">} data */
function findOppositeEdgesBesideEachOther({ NODES, EDGES }) {
	const nodeById = new Map(NODES.map((node) => [node.id, node]));
	const pairs = EDGES.flatMap((edge) => {
		const reverse = EDGES.find((other) => other.from === edge.to && other.to === edge.from);
		const [stay, move] = [nodeById.get(edge.from), nodeById.get(edge.to)];
		return reverse && stay.zone === move.zone ? [{ edges: [edge.id, reverse.id], stay, move }] : [];
	});
	const beside = pairs.find(({ stay, move }) => stay.row === move.row && Math.abs(stay.col - move.col) === 1);
	if (beside) return { edges: beside.edges, move: null, slot: null };
	const taken = new Set(NODES.map((node) => `${node.col},${node.row}`));
	for (const { edges, stay, move } of pairs) {
		const cols = NODES.filter((node) => node.zone === stay.zone).map((node) => node.col);
		for (const col of [stay.col - 1, stay.col + 1]) {
			if (col >= Math.min(...cols) && col <= Math.max(...cols) && !taken.has(`${col},${stay.row}`))
				return { edges, move: move.id, slot: { col, row: stay.row } };
		}
	}
	return null;
}

// Both edges then cross the channel between the two cards as straight runs in neighbouring lanes, so their labels must
// sit side by side along the channel.
test("two edges in opposite directions between cards that sit, or can sit, side by side each keep their label on their edge", async () => {
	const pair = findOppositeEdgesBesideEachOther(pageData);
	assert.ok(pair, "no two cards of one zone with an edge each way sit, or can sit, side by side");
	/** @type {{ errors: string[], value: LabelGeometry[] }} */
	const { errors, value: labels } = await loadPageCopy(
		pair.move
			? `Object.assign(NODES.find((n) => n.id === ${JSON.stringify(pair.move)}), ${JSON.stringify(pair.slot)});`
			: "",
		EDGE_LABELS,
	);
	assert.deepEqual(
		errors.filter((message) => message.endsWith("has no room for its label")),
		[],
	);
	const placed = labels
		.filter((label) => pair.edges.includes(label.id))
		.map((label) => ({ id: label.id, onStretch: onStraightStretch(label) }));
	assert.deepEqual(
		placed.sort((a, b) => a.id.localeCompare(b.id)),
		pair.edges.map((id) => ({ id, onStretch: true })).sort((a, b) => a.id.localeCompare(b.id)),
	);
});

// Each edge label of EDGE_LABELS with its background box, and for each drawn edge the samples of its path, every 2 px,
// that lie strictly inside that box. Edges with no sample inside are left out.
/** @returns {Promise<(LabelGeometry & { under: { id: string, points: Point[] }[] })[]>} */
async function samplesUnderLabels() {
	const [labels, edges] = await Promise.all([evaluate(EDGE_LABELS), sampleEdgePaths()]);
	return labels.map((/** @type {LabelGeometry} */ label) => {
		const box = {
			left: label.center.x - label.width / 2,
			right: label.center.x + label.width / 2,
			top: label.center.y - label.height / 2,
			bottom: label.center.y + label.height / 2,
		};
		const under = edges
			.map(({ id, points }) => ({ id, points: points.filter((point) => strictlyInside(point, box)) }))
			.filter(({ points }) => points.length > 0);
		return { ...label, under };
	});
}

// True when all points share one value of `axis`, within 0.5 px: a horizontal straight run for "y", a vertical one
// for "x". A corner arc changes both.
/**
 * @param {Point[]} points
 * @param {"x" | "y"} axis
 */
function shareAxis(points, axis) {
	return points.every((point) => Math.abs(point[axis] - points[0][axis]) < 0.5);
}

test("a label on a horizontal run covers another edge only where a vertical straight run crosses it", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const covers = [];
	for (const { id, under } of await samplesUnderLabels()) {
		const own = under.find((edge) => edge.id === id);
		if (own === undefined || !shareAxis(own.points, "y")) continue;
		for (const other of under.filter((edge) => edge.id !== id)) {
			if (!shareAxis(other.points, "x")) covers.push(`${id} over ${other.id}`);
		}
	}
	assert.deepEqual(covers, []);
});

// Reads each label's box, its label triangles and the samples of its own edge's drawn path every 1 px within 5 px of the
// box, so that each point of the path lies within 0.5 px of a sample. The sides the edge passes through are those beside
// which a sample lies outside the box, level with it, while other samples lie inside. A triangle's tip is its corner
// farthest outside the box, its side is the side the tip lies beyond, and its two other corners lie on that side.
test("each label has a label triangle on each of the two sides its edge passes through, with its tip on its own edge's drawn path within 1 px", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	/** @type {{ id: string, box: Box, samples: Point[], triangles: Point[][] }[]} */
	const labels = await evaluate(`[...document.querySelectorAll("#edgeLabelsLayer .edge-label-group")].map((label) => {
		const { x, y, width, height } = label.querySelector(".edge-label-bg").getBBox();
		const box = { left: x, right: x + width, top: y, bottom: y + height };
		const path = document.querySelector('#edgesLayer .edge-group[data-id="' + label.dataset.id + '"] .edge-path');
		const samples = [];
		for (let at = 0; at <= path.getTotalLength(); at += 1) {
			const point = path.getPointAtLength(at);
			const near = point.x > box.left - 5 && point.x < box.right + 5 && point.y > box.top - 5 && point.y < box.bottom + 5;
			if (near) samples.push({ x: point.x, y: point.y });
		}
		const triangles = [...label.querySelectorAll(".edge-label-triangle")].map((polygon) =>
			[...polygon.points].map((corner) => ({ x: corner.x, y: corner.y })),
		);
		return { id: label.dataset.id, box, samples, triangles };
	})`);
	/** @type {(point: Point, box: Box) => string} */
	const sideOf = (point, box) => {
		const levelWithSides = point.y > box.top && point.y < box.bottom;
		const levelWithTopAndBottom = point.x > box.left && point.x < box.right;
		if (levelWithSides && levelWithTopAndBottom) return "inside";
		if (levelWithSides) return point.x <= box.left ? "left" : "right";
		if (levelWithTopAndBottom) return point.y <= box.top ? "top" : "bottom";
		return "corner";
	};
	const outside = (/** @type {Point} */ point, /** @type {Box} */ box) =>
		Math.max(box.left - point.x, point.x - box.right, box.top - point.y, point.y - box.bottom);
	/** @type {(box: Box, side: Side) => ["x" | "y", number]} */
	const lineOf = (box, side) =>
		/** @type {Record<Side, ["x" | "y", number]>} */ ({
			left: ["x", box.left],
			right: ["x", box.right],
			top: ["y", box.top],
			bottom: ["y", box.bottom],
		})[side];
	const faults = [];
	for (const { id, box, samples, triangles } of labels) {
		const regions = new Set(samples.map((point) => sideOf(point, box)));
		const through = regions.has("inside") ? ["left", "right", "top", "bottom"].filter((side) => regions.has(side)) : [];
		const marked = [];
		for (const corners of triangles) {
			const tip = corners.reduce((far, corner) => (outside(corner, box) > outside(far, box) ? corner : far));
			const side = outside(tip, box) > 0 ? sideOf(tip, box) : "inside";
			marked.push(side);
			if (!["left", "right", "top", "bottom"].includes(side)) continue;
			const [axis, line] = lineOf(box, /** @type {Side} */ (side));
			if (!corners.filter((corner) => corner !== tip).every((corner) => Math.abs(corner[axis] - line) < 0.5))
				faults.push(`${id}: the ${side} triangle's base is off the label's border`);
			const gap = Math.min(...samples.map((point) => Math.hypot(point.x - tip.x, point.y - tip.y)));
			if (gap > 1) faults.push(`${id}: the ${side} triangle's tip is ${gap.toFixed(2)} px from its edge`);
		}
		const sorted = (/** @type {string[]} */ sides) => [...sides].sort().join(" and ");
		if (sorted(marked) !== sorted(through))
			faults.push(
				`${id}: its edge passes through ${sorted(through) || "no side"}, its triangles sit on ${sorted(marked) || "no side"}`,
			);
	}
	assert.deepEqual(faults, []);
});

// The first edge label whose center the mouse can reach: inside the window, not covered by anything else. The
// inspector slides in and out over the canvas, so it waits until no transition is running.
async function findLabelUnderMouse() {
	await valueAfterSettling(`document.getAnimations().length`, 0);
	return evaluate(`(() => {
		for (const label of document.querySelectorAll("#edgeLabelsLayer .edge-label-group")) {
			const box = label.querySelector(".edge-label-bg").getBoundingClientRect();
			const x = box.x + box.width / 2;
			const y = box.y + box.height / 2;
			const hit = document.elementFromPoint(x, y)?.closest(".edge-label-group");
			if (hit === label) return { x, y, text: label.querySelector(".edge-label-text").textContent };
		}
		return null;
	})()`);
}

test("hovering a shown edge label shows the edge's tooltip, and clicking it selects the edge", async () => {
	await showGraphWithNothingSelected();
	await click("#toggleLabelsBtn");
	const tooltipIsVisible = `document.getElementById("edgeTooltip").classList.contains("visible")`;
	try {
		await mouse("mouseMoved", { x: 1, y: 1 });
		const label = await findLabelUnderMouse();
		assert.ok(label, "the mouse reaches some shown label");

		await mouse("mouseMoved", label);
		assert.equal(await valueAfterSettling(tooltipIsVisible, true), true);
		assert.ok((await text("#ttLabel")).includes(label.text));

		await mouse("mousePressed", label);
		await mouse("mouseReleased", label);
		assert.equal(await valueAfterSettling(`document.getElementById("inspTitle").textContent`, label.text), label.text);

		await mouse("mouseMoved", { x: 1, y: 1 });
		assert.equal(await valueAfterSettling(tooltipIsVisible, false), false);
	} finally {
		await click("#toggleLabelsBtn");
		await mouse("mouseMoved", { x: 1, y: 1 });
		await evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
	}
});

test("an edge's label stays reachable briefly after the pointer leaves the edge", async () => {
	await showGraphWithNothingSelected();
	const edgeEvent = (/** @type {string} */ type) =>
		evaluate(
			`document.querySelector("#edgesLayer .edge-group").dispatchEvent(new MouseEvent("${type}", { bubbles: false }))`,
		);
	const labelCatchesMouse = `[...document.querySelectorAll("#edgeLabelsLayer .edge-label-group")].some(
		(label) => getComputedStyle(label).pointerEvents === "auto",
	)`;
	await edgeEvent("mouseenter");
	await edgeEvent("mouseleave");
	assert.equal(await evaluate(`document.getElementById("edgeTooltip").classList.contains("visible")`), false);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(await evaluate(labelCatchesMouse), true);
	assert.equal(await valueAfterSettling(labelCatchesMouse, false), false);
});

test("a hidden edge label does not catch the mouse", async () => {
	await showGraphWithNothingSelected();
	const { onScreen, caught } = await evaluate(`(() => {
		const centers = [...document.querySelectorAll("#edgeLabelsLayer .edge-label-group")].map((label) => {
			const box = label.querySelector(".edge-label-bg").getBoundingClientRect();
			return { label, x: box.x + box.width / 2, y: box.y + box.height / 2 };
		});
		const onScreen = centers.filter(({ x, y }) => x > 0 && y > 0 && x < innerWidth && y < innerHeight);
		const caught = onScreen.filter(({ label, x, y }) => document.elementFromPoint(x, y)?.closest(".edge-label-group") === label);
		return { onScreen: onScreen.length, caught: caught.length };
	})()`);
	assert.ok(onScreen > 0, "some label centers are inside the window, so the check means something");
	assert.equal(caught, 0);
});

test("hovering an edge shows only its label, and leaving hides it", async () => {
	await showGraphWithNothingSelected();
	const hover = (/** @type {string} */ type) =>
		evaluate(
			`document.querySelector("#edgesLayer .edge-group").dispatchEvent(new MouseEvent("${type}", { bubbles: false }))`,
		);
	assert.equal(await visibleEdgeLabelCount(0), 0);
	await hover("mouseenter");
	assert.equal(await visibleEdgeLabelCount(1), 1);
	await hover("mouseleave");
	assert.equal(await visibleEdgeLabelCount(0), 0);
});

test("the Labels button shows a label for each visible edge and none for a hidden layer", async () => {
	await showGraphWithNothingSelected();
	const { edges } = await badgeCounts();
	try {
		await click("#toggleLabelsBtn");
		assert.equal(await visibleEdgeLabelCount(edges), edges);
		await click("#layerPills .pill");
		const visibleEdges = await evaluate(
			`[...document.querySelectorAll("#edgesLayer .edge-group")].filter((g) => g.style.display !== "none").length`,
		);
		assert.ok(visibleEdges < edges, "turning off a layer hides some edges");
		assert.equal(await visibleEdgeLabelCount(visibleEdges), visibleEdges);
	} finally {
		const pillIsOn = await evaluate(`document.querySelector("#layerPills .pill").classList.contains("active")`);
		if (!pillIsOn) await click("#layerPills .pill");
		const labelsAreOn = await evaluate(`document.getElementById("toggleLabelsBtn").classList.contains("active")`);
		if (labelsAreOn) await click("#toggleLabelsBtn");
	}
});

test("the overview inspector's title names claude-config and its commit", async () => {
	await showGraphWithNothingSelected();
	assert.equal(await text("#inspTitle"), "claude-config: workflow and configuration, at commit 68c1fcc");
});

// The .legend-row elements of the overview inspector section with this title.
/** @param {string} title */
function inspectorRows(title) {
	return `[...document.querySelectorAll("#inspBody .insp-section")]
		.find((section) => section.querySelector(".insp-section-title")?.textContent === ${JSON.stringify(title)})
		.querySelectorAll(".legend-row")`;
}

test("the overview inspector lists each category in the line style of its drawn edges", async () => {
	await showGraphWithNothingSelected();
	const lineStyle = (/** @type {string} */ path) => `(() => {
		const style = getComputedStyle(${path});
		return { stroke: style.stroke, dash: style.strokeDasharray };
	})()`;
	// The name is the label without its count, which is the first text node of .legend-name.
	const categoryLines = await evaluate(`[...${inspectorRows("Relation Layers")}].map((row) => ({
		name: row.querySelector(".legend-name").firstChild.textContent.trim(),
		...${lineStyle(`row.querySelector(".key-edge")`)},
	}))`);
	const drawnLines = [];
	for (const [cat, { label }] of Object.entries(pageData.EDGE_CATEGORIES)) {
		const drawn = `document.querySelector("#edgesLayer .edge-group.cat-${cat} .edge-path")`;
		drawnLines.push({ name: label, ...(await evaluate(lineStyle(drawn))) });
	}
	assert.deepEqual(categoryLines, drawnLines);
});

// The edge inspector shows the full subtitle of both endpoints, so clicking every edge collects all of them.
test("each node's canvas subtitle is the full subtitle, or a prefix of it ending in …", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const edgeIds = await evaluate(`[...document.querySelectorAll("#edgesLayer .edge-group")].map((g) => g.dataset.id)`);
	const fullSubtitles = new Map();
	for (const id of edgeIds) {
		await assertNoErrorsDuring(() => dispatchClick(`#edgesLayer .edge-group[data-id="${id}"]`));
		const chips = await evaluate(
			`[...document.querySelectorAll("#inspBody .rel-chip")].map((c) => [c.dataset.jump, c.querySelector(".rel-chip-label").textContent])`,
		);
		for (const [nodeId, subtitle] of chips) fullSubtitles.set(nodeId, subtitle);
	}
	const canvasSubtitles = await evaluate(
		`[...document.querySelectorAll("#nodesLayer .node-group")].map((g) => [g.dataset.id, [...g.querySelectorAll(".node-subtitle")].map((t) => t.textContent).join(" ")])`,
	);
	for (const [nodeId, shown] of canvasSubtitles) {
		const full = fullSubtitles.get(nodeId);
		assert.ok(full !== undefined, `no edge inspector showed the subtitle of ${nodeId}`);
		if (shown === full) continue;
		assert.ok(shown.endsWith("…") && full.startsWith(shown.slice(0, -1)), `${nodeId} shows "${shown}" for "${full}"`);
	}
});

const MERMAID_EDGE_LINE = /^ {2}\S+ (?:-->|-\.->|==>)\|"(.*)"\| \S+$/;

/** @param {RegExp} pattern */
async function mermaidLineMatches(pattern) {
	const markdown = await text("#mdContent");
	return markdown
		.split("\n")
		.map((line) => line.match(pattern)?.[1])
		.filter((match) => match !== undefined);
}

test("workflow.md Mermaid edge labels are the Relation Matrix labels", async () => {
	const matrixLabels = await evaluate(
		`[...document.querySelectorAll("#matrixBody tr td:nth-child(4)")].map((td) => td.textContent)`,
	);
	const mermaidLabels = (await mermaidLineMatches(MERMAID_EDGE_LINE)).map((label) =>
		label.replaceAll("#lt;", "<").replaceAll("#gt;", ">").replaceAll("#quot;", '"').replaceAll("#35;", "#"),
	);
	assert.deepEqual(mermaidLabels.sort(), matrixLabels.sort());
});

test("workflow.md Mermaid block has one edge line per edge", async () => {
	const { edges } = await badgeCounts();
	assert.equal((await mermaidLineMatches(MERMAID_EDGE_LINE)).length, edges);
});

const MERMAID_DECLARATION_LINE = /^ {4}(\w+)[[({]/;

test("each MERMAID_IDS value has exactly one workflow.md declaration", async () => {
	const declared = await mermaidLineMatches(MERMAID_DECLARATION_LINE);
	assert.deepEqual(declared.sort(), Object.values(pageData.MERMAID_IDS).sort());
});

test("workflow.md export has no replacement characters", async () => {
	assert.equal((await text("#mdContent")).includes("\uFFFD"), false);
});

// Each string inside `value`, with the path that leads to it, such as "NODES.3.rules.1".
/**
 * @param {unknown} value
 * @param {string} path
 * @returns {{ path: string, value: string }[]}
 */
function stringsWithPaths(value, path) {
	if (typeof value === "string") return [{ path, value }];
	if (value === null || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([key, child]) => stringsWithPaths(child, `${path}.${key}`));
}

test("the displayed text names no retired pipeline part and no stale term", async () => {
	const retired = /\/prospect|\/ship|blueprint|tickets\/|52[- ]line|\bhuman/i;
	const texts = [
		...stringsWithPaths(pageData, "pageData"),
		{ path: "#mdContent", value: await text("#mdContent") },
		{
			path: "body without scripts",
			value: await evaluate(`(() => {
				const body = document.body.cloneNode(true);
				for (const script of body.querySelectorAll("script")) script.remove();
				return body.textContent;
			})()`),
		},
	];
	const found = texts
		.filter(({ value }) => retired.test(value))
		.map(({ path, value }) => `${path}: ${value.match(retired)[0]}`);
	assert.deepEqual(found, []);
});

// Table rows start with "| `source` |". Cell 0 is the text before the first "|", so the Relation cell is index 4.
async function exportTableRelationCells() {
	const markdown = await text("#mdContent");
	return markdown
		.split("\n")
		.filter((line) => line.startsWith("| `"))
		.map((line) => line.split(/(?<!\\)\|/)[4].trim());
}

test("workflow.md table writes < and > in relations as HTML entities", async () => {
	const cells = await exportTableRelationCells();
	assert.ok(cells.length > 0, "the export has no table rows");
	for (const cell of cells) assert.doesNotMatch(cell, /[<>]/, `raw < or > in the table cell "${cell}"`);
});

test("workflow.md table relations read back as the Relation Matrix labels", async () => {
	const matrixLabels = await evaluate(
		`[...document.querySelectorAll("#matrixBody tr td:nth-child(4)")].map((td) => td.textContent)`,
	);
	const tableLabels = (await exportTableRelationCells()).map((cell) =>
		cell.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("\\|", "|"),
	);
	assert.deepEqual(tableLabels, matrixLabels);
});

test("the inspector shows the full meta line of each node the canvas truncates", async () => {
	// The page's own meta lines fit their cards, so the copy gives one node a meta line longer than any card holds.
	const meta = "m".repeat(200);
	const selector = `#nodesLayer .node-group[data-id="${pageData.NODES[0].id}"]`;
	const { errors, value } = await loadPageCopy(
		`NODES[0].meta = ${JSON.stringify(meta)};`,
		`(() => {
			const g = document.querySelector(${JSON.stringify(selector)});
			// The first .node-meta of a node is its "N rel" count; the last one is the meta line.
			const shown = [...g.querySelectorAll(".node-meta")].at(-1).textContent;
			g.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			return [shown, document.querySelector("#inspBody .insp-meta").textContent];
		})()`,
	);
	assert.deepEqual(errors, []);
	const [shown, full] = value;
	assert.ok(shown.endsWith("…"), `the canvas shows the meta line "${shown}" uncut`);
	assert.equal(full, meta);
	assert.ok(
		full.startsWith(shown.slice(0, -1)),
		`the canvas shows "${shown}", which the full meta does not start with`,
	);
});

test("the copy button puts the workflow.md text on the clipboard", async () => {
	await devtools.send("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
	// Reading the clipboard needs a focused document, which headless Chromium does not have by default.
	await devtools.send("Emulation.setFocusEmulationEnabled", { enabled: true });
	try {
		await click(`.nav-tab[data-view="markdown"]`);
		assert.equal(await clickCopyAndWaitForToast(), "Copied workflow.md to clipboard");
		const copied = await evaluate(`navigator.clipboard.readText()`);
		assert.equal(copied, await text("#mdContent"));
	} finally {
		await devtools.send("Emulation.setFocusEmulationEnabled", { enabled: false });
	}
});

// The copy handler shows a toast when it finishes, so waiting for the toast waits for the asynchronous copy.
// A toast stays visible for 2.4 s, so the previous test's toast is cleared first.
async function clickCopyAndWaitForToast() {
	await evaluate(`(() => {
		const toast = document.getElementById("toast");
		toast.classList.remove("visible");
		toast.textContent = "";
	})()`);
	await assertNoErrorsDuring(() => click("#copyMdBtn"));
	return waitForToast();
}

async function waitForToast() {
	for (let attempt = 0; attempt < 50; attempt++) {
		if (await evaluate(`document.getElementById("toast").classList.contains("visible")`)) return text("#toast");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("the copy button showed no toast");
}

// The Clipboard API is missing outside secure contexts, so the stub removes it the way such a page sees it.
// execCommandBody holds the statements the stubbed document.execCommand("copy") runs.
/** @param {string} execCommandBody */
async function copyWithoutClipboardApi(execCommandBody) {
	await click(`.nav-tab[data-view="markdown"]`);
	await evaluate(`(() => {
		window.__copiedTexts = [];
		window.__realClipboard = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
		Object.defineProperty(Navigator.prototype, "clipboard", { configurable: true, get: () => undefined });
		document.execCommand = (command) => {
			if (command === "copy") window.__copiedTexts = [...document.querySelectorAll("textarea")].map((t) => t.value);
			${execCommandBody}
		};
	})()`);
	try {
		const toast = await clickCopyAndWaitForToast();
		return { copiedTexts: await evaluate(`window.__copiedTexts`), toast };
	} finally {
		await evaluate(`(() => {
			Object.defineProperty(Navigator.prototype, "clipboard", window.__realClipboard);
			delete document.execCommand;
			delete window.__copiedTexts;
			delete window.__realClipboard;
		})()`);
	}
}

test("the copy button falls back to a selected textarea when the Clipboard API is missing", async () => {
	const { copiedTexts, toast } = await copyWithoutClipboardApi("return true;");
	assert.deepEqual(copiedTexts, [await text("#mdContent")]);
	assert.equal(toast, "Copied workflow.md to clipboard");
});

test("the copy button asks for a manual copy when the fallback fails too", async () => {
	const { toast } = await copyWithoutClipboardApi("return false;");
	assert.equal(toast, "Select and copy the text block manually");
});

test("the copy button asks for a manual copy when the fallback throws", async () => {
	const { toast } = await copyWithoutClipboardApi(`throw new Error("blocked");`);
	assert.equal(toast, "Select and copy the text block manually");
});

// Moves the mouse over the element, reads its computed style, and moves the mouse away again.
/**
 * @param {string} selector
 * @param {string[]} properties
 */
async function hoveredStyle(selector, properties) {
	const [x, y] = await evaluate(
		`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
	);
	await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
	// Buttons fade their hover background in, and computed style reports the value mid-fade.
	await new Promise((resolve) => setTimeout(resolve, 300));
	try {
		return await evaluate(
			`(() => { const s = getComputedStyle(document.querySelector(${JSON.stringify(selector)})); return ${JSON.stringify(properties)}.map((p) => s[p]); })()`,
		);
	} finally {
		await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
	}
}

test("a disabled button shows no hover style", async () => {
	await click(`.nav-tab[data-view="journey"]`);
	await click("#journeyTabs .journey-pill");
	assert.equal(await evaluate(`document.getElementById("prevStepBtn").disabled`), true, "Prev is enabled on step 1");
	const properties = ["backgroundColor", "borderColor", "cursor"];
	const [background, border, cursor] = await hoveredStyle("#prevStepBtn", properties);
	const [plainBackground, plainBorder] = await evaluate(
		`(() => { const s = getComputedStyle(document.getElementById("closeInspectorBtn")); return [s.backgroundColor, s.borderColor]; })()`,
	);
	assert.equal(background, plainBackground, "the disabled button gets the hover background");
	assert.equal(border, plainBorder, "the disabled button gets the hover border");
	assert.equal(cursor, "default");
});

test("a primary button keeps its own hover background", async () => {
	await click(`.nav-tab[data-view="markdown"]`);
	const [primary] = await hoveredStyle("#copyMdBtn", ["backgroundColor"]);
	const [plain] = await hoveredStyle("#downloadMdBtn", ["backgroundColor"]);
	assert.notEqual(primary, plain, "Copy workflow.md hovers like a plain button");
});

// Page-side source of a function that returns the literal colors in a CSS value: hex values, color functions and
// named colors. transparent, currentcolor and the global keywords are the same in every theme, so they do not count.
// A word that names a CSS property does not count either: transition-property holds "background", which is also the
// deprecated system color Background.
const LITERAL_COLORS = `((value) => {
	const notPalette = ["transparent", "currentcolor", "inherit", "initial", "unset", "revert", "revert-layer"];
	const functions = value.match(/#[0-9a-f]{3,8}\\b|\\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\([^)]*\\)/gi) ?? [];
	const words = (value.match(/(?<![-\\w#])[a-z]+(?![-\\w(])/gi) ?? []).filter(
		(word) =>
			!notPalette.includes(word.toLowerCase()) &&
			!(word in document.documentElement.style) &&
			CSS.supports("color", word),
	);
	return [...functions, ...words];
})`;

test("a literal color appears in the stylesheet only in a custom property on :root", async () => {
	const misplaced = await evaluate(`(() => {
		const literalColors = ${LITERAL_COLORS};
		const misplaced = [];
		const visit = (rules) => {
			for (const rule of rules) {
				if (rule.cssRules) visit(rule.cssRules);
				if (!rule.style) continue;
				const where = rule.selectorText ?? rule.keyText ?? rule.cssText.slice(0, 40);
				for (const property of rule.style) {
					if (rule.selectorText?.startsWith(":root") && property.startsWith("--")) continue;
					const colors = literalColors(rule.style.getPropertyValue(property));
					if (colors.length) misplaced.push(where + " { " + property + ": " + colors.join(", ") + " }");
				}
			}
		};
		for (const sheet of document.styleSheets) visit(sheet.cssRules);
		return misplaced;
	})()`);
	assert.deepEqual(misplaced, []);
});

// Returns, for each element that holds a literal color in its inline style or in a fill, stroke, flood-color or
// stop-color attribute, one line naming the element and the color. The script's --c-* custom properties on the root
// element do not count.
function elementsWithLiteralColors() {
	return evaluate(`(() => {
		const literalColors = ${LITERAL_COLORS};
		const found = [];
		for (const el of document.querySelectorAll("*")) {
			const name = el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + "." + el.getAttribute("class");
			for (const property of el.style) {
				if (el === document.documentElement && property.startsWith("--")) continue;
				const colors = literalColors(el.style.getPropertyValue(property));
				if (colors.length) found.push(name + " style " + property + ": " + colors.join(", "));
			}
			for (const attribute of ["fill", "stroke", "flood-color", "stop-color"]) {
				const colors = literalColors(el.getAttribute(attribute) ?? "");
				if (colors.length) found.push(name + " " + attribute + ": " + colors.join(", "));
			}
		}
		return found;
	})()`);
}

test("no element holds a literal color in its inline style or color attributes, on any tab", async () => {
	await showGraphWithNothingSelected();
	// The hovered edge fills the tooltip, and the overview inspector shows the key until a node is selected.
	const hoverEdge = (/** @type {string} */ type) =>
		evaluate(
			`document.querySelector("#edgesLayer .edge-group").dispatchEvent(new MouseEvent("${type}", { bubbles: false }))`,
		);
	await hoverEdge("mouseenter");
	/** @type {Record<string, string[]>} */
	const found = { overview: await elementsWithLiteralColors() };
	await hoverEdge("mouseleave");
	await dispatchClick(`#nodesLayer .node-group`);
	found.graph = await elementsWithLiteralColors();
	await click(`.nav-tab[data-view="journey"]`);
	await click("#journeyTabs .journey-pill");
	found.journey = await elementsWithLiteralColors();
	for (const view of ["matrix", "markdown"]) {
		await click(`.nav-tab[data-view="${view}"]`);
		found[view] = await elementsWithLiteralColors();
	}
	assert.deepEqual(found, { overview: [], graph: [], journey: [], matrix: [], markdown: [] });
});

// Emulates the system's color scheme `scheme`, "light" or "dark".
/** @param {Theme} scheme */
function emulateColorScheme(scheme) {
	return devtools.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
}

// Runs `action` with the system's color scheme emulated as `scheme`, and then ends the emulation.
/**
 * @param {Theme} scheme
 * @param {() => Promise<unknown>} action
 */
async function withColorScheme(scheme, action) {
	await emulateColorScheme(scheme);
	try {
		await action();
	} finally {
		await devtools.send("Emulation.setEmulatedMedia", { features: [] });
	}
}

// The body's computed background and text colors and each --c-<type> on the root element, all as lower-case hex.
/** @returns {Promise<ThemeColors>} */
function themeColors() {
	return evaluate(`(() => {
		const hex = (rgb) => "#" + rgb.match(/\\d+/g).slice(0, 3).map((n) => Number(n).toString(16).padStart(2, "0")).join("");
		const body = getComputedStyle(document.body);
		const root = getComputedStyle(document.documentElement);
		const nodeColors = {};
		for (const type of ${JSON.stringify(Object.keys(pageData.NODE_COLORS))}) {
			nodeColors[type] = root.getPropertyValue("--c-" + type).trim().toLowerCase();
		}
		return { background: hex(body.backgroundColor), text: hex(body.color), nodeColors };
	})()`);
}

// The theme colors the page should show: the body's background and text, and each node type's color for the theme.
/**
 * @param {Theme} theme
 * @param {string} background
 * @param {string} text
 * @returns {ThemeColors}
 */
function expectedThemeColors(theme, background, text) {
	/** @type {Record<string, string>} */
	const nodeColors = {};
	for (const [type, colors] of Object.entries(pageData.NODE_COLORS)) nodeColors[type] = colors[theme];
	return { background, text, nodeColors };
}

test("the page shows the dark theme while the system prefers dark", async () => {
	await withColorScheme("dark", async () => {
		await loadPage(PAGE_URL.href);
		assert.deepEqual(await themeColors(), expectedThemeColors("dark", "#0d1117", "#e6edf3"));
	});
});

test("the page shows the light theme while the system prefers light", async () => {
	await withColorScheme("light", async () => {
		await loadPage(PAGE_URL.href);
		assert.deepEqual(await themeColors(), expectedThemeColors("light", "#fafafb", "#2c3659"));
	});
});

test("the page switches from the dark to the light theme without a reload when the system setting changes", async () => {
	await withColorScheme("dark", async () => {
		await loadPage(PAGE_URL.href);
		assert.equal((await themeColors()).background, "#0d1117", "the page did not start in the dark theme");
		await emulateColorScheme("light");
		// Chromium fires the media query's change event a few frames after the emulation changes.
		await valueAfterSettling("getComputedStyle(document.body).backgroundColor", "rgb(250, 250, 251)");
		assert.deepEqual(await themeColors(), expectedThemeColors("light", "#fafafb", "#2c3659"));
	});
});

// Emulates the system's color scheme `scheme` and waits until the page's own change listener has run. A media query
// list fires change in the order the lists were created, so the page's list, made at load, fires before the one made
// here.
/** @param {Theme} scheme */
async function changeColorSchemeAfterLoad(scheme) {
	await evaluate(`window.schemeChanged = new Promise((resolve) =>
		matchMedia("(prefers-color-scheme: light)").addEventListener("change", resolve, { once: true }),
	); undefined`);
	await emulateColorScheme(scheme);
	await evaluate(`window.schemeChanged.then(() => undefined)`);
}

// The theme switch as the reader sees it: whether each of its two buttons is highlighted and pressed, its title, and
// the right button's aria-label and icon: "sun", "moon" or "none".
function themeSwitch() {
	return evaluate(`(() => {
		const option = (id) => {
			const button = document.getElementById(id);
			return { active: button.classList.contains("active"), pressed: button.getAttribute("aria-pressed"), title: button.title };
		};
		const right = document.getElementById("themeToggleBtn");
		return {
			auto: option("themeAutoBtn"),
			right: { ...option("themeToggleBtn"), label: right.getAttribute("aria-label"), icon: right.querySelector("svg.theme-icon circle") ? "sun" : right.querySelector("svg.theme-icon path") ? "moon" : "none" },
		};
	})()`);
}

// The right button's aria-label, title and icon while each theme is in effect.
const THEME_SWITCH_RIGHT = {
	light: { label: "Light theme", title: "Switch to the dark theme", icon: "sun" },
	dark: { label: "Dark theme", title: "Switch to the light theme", icon: "moon" },
};

// The theme switch with Auto pressed or the right button pressed, while the theme `theme` is in effect.
/**
 * @param {boolean} autoPressed
 * @param {Theme} theme
 */
function expectedThemeSwitch(autoPressed, theme) {
	return {
		auto: { active: autoPressed, pressed: String(autoPressed), title: "Follow the system's light or dark setting" },
		right: { active: !autoPressed, pressed: String(!autoPressed), ...THEME_SWITCH_RIGHT[theme] },
	};
}

function darkThemeColors() {
	return expectedThemeColors("dark", "#0d1117", "#e6edf3");
}

function lightThemeColors() {
	return expectedThemeColors("light", "#fafafb", "#2c3659");
}

// Storage persists across loads in the test profile, so a test that sets the theme setting ends by removing the key.
async function reloadWithStorageCleared() {
	await evaluate(`localStorage.removeItem("claude-config-workflow-diagram:theme-setting")`);
	await loadPage(PAGE_URL.href);
}

test("the theme switch shows auto pressed and the system's theme on every tab", async () => {
	await withColorScheme("dark", async () => {
		await loadPage(PAGE_URL.href);
		const views = await evaluate(`[...document.querySelectorAll(".nav-tab")].map((tab) => tab.dataset.view)`);
		for (const view of views) {
			await click(`.nav-tab[data-view="${view}"]`);
			assert.ok(
				await evaluate(`document.querySelector(".theme-switch")?.getClientRects().length > 0`),
				`the theme switch is not rendered on the ${view} tab`,
			);
			assert.deepEqual(await themeSwitch(), expectedThemeSwitch(true, "dark"), `the theme switch on the ${view} tab`);
		}
	});
	await reloadWithStorageCleared();
});

test("the right button switches between light and dark, and Auto goes back to the system's theme", async () => {
	await withColorScheme("dark", async () => {
		await loadPage(PAGE_URL.href);
		for (const [button, autoPressed, theme, colors] of /** @type {[string, boolean, Theme, ThemeColors][]} */ ([
			["#themeToggleBtn", false, "light", lightThemeColors()],
			["#themeToggleBtn", false, "dark", darkThemeColors()],
			["#themeAutoBtn", true, "dark", darkThemeColors()],
			["#themeAutoBtn", true, "dark", darkThemeColors()],
		])) {
			await click(button);
			assert.deepEqual(await themeSwitch(), expectedThemeSwitch(autoPressed, theme), `after a click on ${button}`);
			assert.deepEqual(await themeColors(), colors, `the colors after a click on ${button}`);
		}
	});
	await reloadWithStorageCleared();
});

test("the setting light or dark keeps its theme and its pressed right button when the system setting changes", async () => {
	await withColorScheme("light", async () => {
		await loadPage(PAGE_URL.href);
		await click("#themeToggleBtn");
		await click("#themeToggleBtn");
		assert.deepEqual(await themeSwitch(), expectedThemeSwitch(false, "light"), "two clicks did not set light");
		await changeColorSchemeAfterLoad("dark");
		assert.deepEqual(await themeSwitch(), expectedThemeSwitch(false, "light"));
		assert.deepEqual(await themeColors(), lightThemeColors());
		await click("#themeToggleBtn");
		await changeColorSchemeAfterLoad("light");
		assert.deepEqual(await themeSwitch(), expectedThemeSwitch(false, "dark"));
		assert.deepEqual(await themeColors(), darkThemeColors());
	});
	await reloadWithStorageCleared();
});

test("in auto, the right button's icon and aria-label follow a change of the system setting", async () => {
	await withColorScheme("dark", async () => {
		await loadPage(PAGE_URL.href);
		assert.deepEqual(await themeSwitch(), expectedThemeSwitch(true, "dark"), "the page did not start in auto and dark");
		await changeColorSchemeAfterLoad("light");
		assert.deepEqual(await themeSwitch(), expectedThemeSwitch(true, "light"));
		assert.deepEqual(await themeColors(), lightThemeColors());
	});
	await reloadWithStorageCleared();
});

test("a setting chosen on the theme switch survives a reload", async () => {
	await withColorScheme("dark", async () => {
		await loadPage(PAGE_URL.href);
		await click("#themeToggleBtn");
		await loadPage(PAGE_URL.href);
		assert.deepEqual(await themeSwitch(), expectedThemeSwitch(false, "light"), "light did not survive the reload");
		assert.deepEqual(await themeColors(), lightThemeColors());
		await click("#themeAutoBtn");
		await loadPage(PAGE_URL.href);
		assert.deepEqual(await themeSwitch(), expectedThemeSwitch(true, "dark"), "auto did not survive the reload");
		assert.deepEqual(await themeColors(), darkThemeColors());
	});
	await reloadWithStorageCleared();
});

// Runs `action` with the JavaScript statements `source` run before the page's own script on each load, then removes
// them and reloads the page, so that the page left behind has run none of them.
/**
 * @param {string} source
 * @param {() => Promise<unknown>} action
 */
async function withScriptBeforePage(source, action) {
	const { identifier } = await devtools.send("Page.addScriptToEvaluateOnNewDocument", { source });
	try {
		await action();
	} finally {
		await devtools.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
		await loadPage(PAGE_URL.href);
	}
}

// The messages of the console.warn calls the page writes during `action`.
/** @param {() => Promise<unknown>} action */
async function warningsDuring(action) {
	/** @type {string[]} */
	const warnings = [];
	const stopListening = devtools.on((msg) => {
		if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "warning") {
			warnings.push(
				msg.params.args
					.map((/** @type {{ value?: unknown, description?: string }} */ arg) => arg.value ?? arg.description)
					.join(" "),
			);
		}
	});
	try {
		await action();
	} finally {
		stopListening();
	}
	return warnings;
}

test("a stored setting is in effect at the first frame", async () => {
	await withColorScheme("light", async () => {
		await loadPage(PAGE_URL.href);
		await evaluate(`localStorage.setItem("claude-config-workflow-diagram:theme-setting", "dark")`);
		await withScriptBeforePage(
			`window.themeAtFirstFrame = new Promise((resolve) =>
				requestAnimationFrame(() => resolve(document.documentElement.dataset.theme)),
			);`,
			async () => {
				await loadPage(PAGE_URL.href);
				assert.equal(await evaluate(`window.themeAtFirstFrame`), "dark");
			},
		);
	});
	await reloadWithStorageCleared();
});

test("a stored value that is not a setting starts the page in auto", async () => {
	await withColorScheme("dark", async () => {
		await loadPage(PAGE_URL.href);
		await evaluate(`localStorage.setItem("claude-config-workflow-diagram:theme-setting", "sepia")`);
		await assertNoErrorsDuring(() => loadPage(PAGE_URL.href));
		assert.deepEqual(await themeSwitch(), expectedThemeSwitch(true, "dark"));
		assert.deepEqual(await themeColors(), darkThemeColors());
	});
	await reloadWithStorageCleared();
});

test("with storage refused, the page starts in auto, the switch works until reload, and the page reports no error", async () => {
	await withColorScheme("dark", async () => {
		await withScriptBeforePage(
			`Object.defineProperty(window, "localStorage", {
				get() {
					throw new DOMException("The operation is insecure.", "SecurityError");
				},
			});`,
			async () => {
				const warnings = await warningsDuring(() =>
					assertNoErrorsDuring(async () => {
						await loadPage(PAGE_URL.href);
						assert.deepEqual(await themeSwitch(), expectedThemeSwitch(true, "dark"), "the page did not start in auto");
						await click("#themeToggleBtn");
					}),
				);
				assert.deepEqual(await themeSwitch(), expectedThemeSwitch(false, "light"));
				assert.deepEqual(await themeColors(), lightThemeColors());
				assert.equal(warnings.length, 2, `expected a warning for the read and one for the write, got: ${warnings}`);
				assert.match(warnings[0], /read.*The operation is insecure\./);
				assert.match(warnings[1], /write.*The operation is insecure\./);
			},
		);
	});
	await reloadWithStorageCleared();
});

test("with storage writes refused, the switch works and a reload starts in auto", async () => {
	await withColorScheme("dark", async () => {
		await withScriptBeforePage(
			`Storage.prototype.setItem = function () {
				throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
			};`,
			async () => {
				await loadPage(PAGE_URL.href);
				const warnings = await warningsDuring(() => assertNoErrorsDuring(() => click("#themeToggleBtn")));
				assert.deepEqual(await themeSwitch(), expectedThemeSwitch(false, "light"));
				assert.deepEqual(await themeColors(), lightThemeColors());
				assert.equal(warnings.length, 1, `expected one warning for the write, got: ${warnings}`);
				assert.match(warnings[0], /write.*The quota has been exceeded\./);
				await loadPage(PAGE_URL.href);
				assert.deepEqual(await themeSwitch(), expectedThemeSwitch(true, "dark"), "the reload did not start in auto");
			},
		);
	});
	await reloadWithStorageCleared();
});

// Runs `action` with the window emulated at `width` by `height` px, and then ends the emulation.
/**
 * @param {number} width
 * @param {number} height
 * @param {() => Promise<unknown>} action
 */
async function atWindowSize(width, height, action) {
	await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
	try {
		await action();
	} finally {
		await devtools.send("Emulation.clearDeviceMetricsOverride");
	}
}

// The rectangles of the tabs and the theme switch, the top bar's right edge minus its padding-right, and the gap
// between the tabs and the switch.
function topbarLayout() {
	return evaluate(`(() => {
		const rect = (selector) => {
			const { left, top, right, bottom } = document.querySelector(selector).getBoundingClientRect();
			return { left, top, right, bottom };
		};
		const topbar = document.querySelector(".topbar");
		return {
			contentRight: topbar.getBoundingClientRect().right - parseFloat(getComputedStyle(topbar).paddingRight),
			gap: parseFloat(getComputedStyle(document.querySelector(".topbar-end")).columnGap),
			tabs: rect(".nav-tabs"),
			themeSwitch: rect(".theme-switch"),
		};
	})()`);
}

test("the theme switch ends the top bar with the tabs just before it, and a click on it moves no tab", async () => {
	// At 600 px the switch wraps onto its own row, at 1024 px the tabs and the switch share the second row, and at
	// 1600 px the top bar is one row.
	for (const width of [600, 1024, 1600]) {
		await atWindowSize(width, 900, async () => {
			const layout = await topbarLayout();
			assert.ok(
				Math.abs(layout.themeSwitch.right - layout.contentRight) < 0.5,
				`at ${width} px the switch ends at ${layout.themeSwitch.right}, not at the top bar's edge ${layout.contentRight}`,
			);
			assert.ok(
				[layout.contentRight, layout.themeSwitch.left - layout.gap].some(
					(edge) => Math.abs(layout.tabs.right - edge) < 0.5,
				),
				`at ${width} px the tabs end at ${layout.tabs.right}, neither at the top bar's edge ${layout.contentRight} nor one gap before the switch at ${layout.themeSwitch.left}`,
			);
			await click("#themeToggleBtn");
			assert.deepEqual(
				(await topbarLayout()).tabs,
				layout.tabs,
				`at ${width} px a click on the right button moved the tabs`,
			);
		});
	}
	await reloadWithStorageCleared();
});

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
