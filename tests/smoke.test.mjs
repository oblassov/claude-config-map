// Smoke tests: load the page in headless Chromium and drive it through its own controls, over the Chrome
// DevTools Protocol. Chromium needs sockets that the Claude Code sandbox blocks, so run these outside it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PAGE_URL = new URL("../workflow-lean-architecture.html", import.meta.url);

let chromium;
let profileDir;
let devtools;
const pageErrors = [];
// The page's NODES, EDGES, ZONES and JOURNEYS, read once before the tests.
let pageData;

function launchChromium(userDataDir) {
	const proc = spawn(
		"chromium",
		[
			"--headless=new",
			"--disable-gpu",
			"--no-first-run",
			"--remote-debugging-port=0",
			`--user-data-dir=${userDataDir}`,
			"about:blank",
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	return new Promise((resolve, reject) => {
		let stderr = "";
		proc.stderr.on("data", (chunk) => {
			stderr += chunk;
			const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
			if (match) resolve({ proc, browserUrl: match[1] });
		});
		proc.on("error", (err) => reject(new Error(`cannot start chromium: ${err.message}`)));
		proc.on("exit", (code) =>
			reject(new Error(`chromium exited with code ${code} before DevTools started:\n${stderr.slice(-2000)}`)),
		);
	});
}

async function connectToPage(browserUrl) {
	const { host } = new URL(browserUrl);
	const targets = await (await fetch(`http://${host}/json/list`)).json();
	const page = targets.find((t) => t.type === "page");
	if (!page) throw new Error(`chromium at ${host} has no page target`);

	const ws = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve);
		ws.addEventListener("error", () => reject(new Error(`cannot connect to ${page.webSocketDebuggerUrl}`)));
	});

	let nextId = 1;
	const pending = new Map();
	const listeners = [];
	ws.addEventListener("message", (event) => {
		const msg = JSON.parse(event.data);
		if (msg.id === undefined) {
			for (const listener of listeners) listener(msg);
			return;
		}
		const call = pending.get(msg.id);
		pending.delete(msg.id);
		if (msg.error) call.reject(new Error(`${call.method}: ${msg.error.message}`));
		else call.resolve(msg.result);
	});

	return {
		send(method, params = {}) {
			const id = nextId++;
			ws.send(JSON.stringify({ id, method, params }));
			return new Promise((resolve, reject) => pending.set(id, { resolve, reject, method }));
		},
		// Returns a function that removes the listener again.
		on(listener) {
			listeners.push(listener);
			return () => listeners.splice(listeners.indexOf(listener), 1);
		},
		close() {
			ws.close();
		},
	};
}

function recordPageErrors(msg) {
	if (msg.method === "Runtime.exceptionThrown") {
		const details = msg.params.exceptionDetails;
		pageErrors.push(details.exception?.description ?? details.text);
	} else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
		pageErrors.push(msg.params.args.map((arg) => arg.value ?? arg.description).join(" "));
	} else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
		pageErrors.push(msg.params.entry.text);
	}
}

async function evaluate(expression) {
	const { result, exceptionDetails } = await devtools.send("Runtime.evaluate", {
		expression,
		returnByValue: true,
		awaitPromise: true,
	});
	if (exceptionDetails) {
		throw new Error(`${expression}\nthrew: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
	}
	return result.value;
}

function click(selector) {
	return evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

// SVG elements have no click() method, so the canvas nodes get a dispatched click instead.
function dispatchClick(selector) {
	return evaluate(
		`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent("click", { bubbles: true }))`,
	);
}

function text(selector) {
	return evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
}

async function badgeCounts() {
	const badge = await evaluate(`document.getElementById("statsBadge").textContent`);
	const [nodes, edges] = badge.match(/\d+/g).map(Number);
	return { nodes, edges };
}

async function assertNoErrorsDuring(action) {
	const start = pageErrors.length;
	await action();
	assert.deepEqual(pageErrors.slice(start), [], "the page reported errors");
}

before(async () => {
	profileDir = await mkdtemp(join(tmpdir(), "smoke-chromium-"));
	const launched = await launchChromium(profileDir);
	chromium = launched.proc;
	devtools = await connectToPage(launched.browserUrl);
	devtools.on(recordPageErrors);
	await devtools.send("Runtime.enable");
	await devtools.send("Log.enable");
	await devtools.send("Page.enable");
	await loadPage(PAGE_URL.href);
	// The data lives inside the page script's function, so a copy of the page hands it out on window.
	({ value: pageData } = await loadPageCopy(
		"window.pageData = { NODE_COLORS, EDGE_CATEGORIES, NODES, EDGES, ZONES, JOURNEYS, MERMAID_IDS };",
		"window.pageData",
	));
});

async function loadPage(url) {
	/** @type {() => void} */
	let stopListening;
	const loaded = new Promise((resolve) => {
		stopListening = devtools.on((msg) => msg.method === "Page.loadEventFired" && resolve());
	});
	await devtools.send("Page.navigate", { url });
	await loaded;
	stopListening();
}

// Loads a copy of the page that runs the JavaScript statements `edit` on the data just before init(), and returns the
// errors the copy reported and the value of the expression `read` on the copy. It then loads the real page again, and
// the copy's errors leave pageErrors.
async function loadPageCopy(edit, read) {
	const page = await readFile(PAGE_URL, "utf8");
	const marker = "\n\t\t\t\tinit();\n";
	assert.ok(page.includes(marker), "the page has no init() call to insert the edit before");
	const copy = join(profileDir, "page-with-data.html");
	await writeFile(
		copy,
		page.replace(marker, () => `\n${edit}\n${marker.slice(1)}`),
	);
	const start = pageErrors.length;
	try {
		await loadPage(pathToFileURL(copy).href);
		const value = await evaluate(read);
		return { errors: pageErrors.splice(start), value };
	} finally {
		await loadPage(PAGE_URL.href);
	}
}

// Loads a copy of the page that runs the JavaScript statements `edit` on the data just before init(), and returns the
// errors the copy reported.
async function loadPageWithData(edit) {
	return (await loadPageCopy(edit, "undefined")).errors;
}

after(async () => {
	devtools?.close();
	if (chromium && chromium.exitCode === null) {
		// Chromium keeps writing to its profile until it exits, so the profile can only be removed afterwards.
		const exited = new Promise((resolve) => chromium.once("exit", resolve));
		chromium.kill();
		await exited;
	}
	// Chromium's child processes may still write to the profile for a moment after it exits.
	if (profileDir) await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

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
	assert.equal(await text("#inspTitle"), "claude-config: workflow and configuration, at commit 6248ba6");
});

test("a matrix node button opens the full graph with that node selected", async () => {
	await click(`.nav-tab[data-view="matrix"]`);
	const nodeTitle = await text("#matrixBody .matrix-node-btn");
	await assertNoErrorsDuring(() => click("#matrixBody .matrix-node-btn"));
	assert.equal(await evaluate(`document.querySelector(".nav-tab.active").dataset.view`), "graph");
	assert.equal(await text("#inspTitle"), nodeTitle);
});

// A matrix node button zooms the canvas onto its node, so the view is fitted to the whole canvas again.
async function showGraphWithNothingSelected() {
	await click(`.nav-tab[data-view="graph"]`);
	await click("#fitBtn");
	await evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
}

// Polls until the page's value of `expression` equals `expected`, or 2 s pass, and returns the last value read. The
// page fades labels over 0.16 s and ends an edge hover after a short delay, so the new state is not instant.
async function valueAfterSettling(expression, expected) {
	let value = await evaluate(expression);
	for (let waited = 0; value !== expected && waited < 2000; waited += 25) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		value = await evaluate(expression);
	}
	return value;
}

// Counts the edge labels the user can see: rendered (no display:none on the label or an ancestor) and fully opaque.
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
function cardBoxes() {
	return evaluate(`[...document.querySelectorAll("#nodesLayer .node-group")].map((group) => {
		const [x, y] = group.getAttribute("transform").match(/-?[0-9.]+/g).map(Number);
		const box = group.querySelector(".node-card").getBBox();
		return { id: group.dataset.id, zone: group.dataset.zone, left: x + box.x, top: y + box.y, right: x + box.x + box.width, bottom: y + box.y + box.height };
	})`);
}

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
	const lines = (card) => ({
		left: card.left,
		right: card.right,
		top: card.top,
		bottom: card.bottom,
		centerX: (card.left + card.right) / 2,
		centerY: (card.top + card.bottom) / 2,
	});
	const lineSets = new Map();
	const addLine = (key, value) => lineSets.set(key, (lineSets.get(key) ?? new Set()).add(value));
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
	const edge = (key) => [...lineSets.get(key)][0];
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

// ---- The cost of a route, searched on a rebuilt map of streets ---------------------------------------------------

// The cost of a route, in intersections: 1 for each intersection it passes, 8 for each turn, 1 for each crossing with a
// route of an edge that shares a card, once for each card they share, and a quarter for each port that the other routes
// hold on the left or right side of an end.
const TURN_COST = 8;
const PORT_COST = 0.25;
const DIRECTIONS = [
	{ dx: 0, dy: -1 },
	{ dx: 1, dy: 0 },
	{ dx: 0, dy: 1 },
	{ dx: -1, dy: 0 },
];

// The streets of the map as grids of line indices: a map column has the lines channel, left, center and right, and a map
// row has channel, title (only the top row of a zone), top, center and bottom, and one last channel closes each axis.
// zoneOf maps a card id to its zone.
function buildStreetMap(zoneOf) {
	const topRows = new Map();
	for (const { id, row } of pageData.NODES) {
		const zone = zoneOf.get(id);
		topRows.set(zone, Math.min(topRows.get(zone) ?? row, row));
	}
	const rows = [];
	const size = mapSize();
	let height = 0;
	for (let row = 0; row < size.rows; row++) {
		const channel = height++;
		const title = [...topRows.values()].includes(row) ? height++ : null;
		rows.push({ channel, title, top: height++, center: height++, bottom: height++ });
	}
	height++;
	const width = size.columns * 4 + 1;
	const column = (col) => ({ left: col * 4 + 1, center: col * 4 + 2, right: col * 4 + 3 });
	const cards = new Map();
	for (const { id, col, row } of pageData.NODES) {
		cards.set(id, {
			id,
			row,
			x0: column(col).left,
			x1: column(col).right,
			y0: rows[row].top,
			y1: rows[row].bottom,
		});
	}
	const cardAt = new Array(width * height).fill(null);
	for (const card of cards.values()) {
		for (let y = card.y0; y <= card.y1; y++) for (let x = card.x0; x <= card.x1; x++) cardAt[y * width + x] = card;
	}
	// A zone holds the slots of its cards and the streets between them, and the title line above its top row.
	const zoneAt = new Array(width * height).fill(null);
	const titleSpans = new Map();
	const textBlocks = [];
	for (const zone of new Set(zoneOf.values())) {
		const own = [...cards.values()].filter((card) => zoneOf.get(card.id) === zone);
		const territory = {
			x0: Math.min(...own.map((card) => card.x0)),
			x1: Math.max(...own.map((card) => card.x1)),
			y0: rows[Math.min(...own.map((card) => card.row))].title,
			y1: Math.max(...own.map((card) => card.y1)),
		};
		for (let y = territory.y0; y <= territory.y1; y++) {
			for (let x = territory.x0; x <= territory.x1; x++) zoneAt[y * width + x] ||= zone;
		}
		// The text blocks the left and center streets of the zone's first card column, and wraps to end before its right
		// street.
		const textEnd = territory.x0 + 1;
		textBlocks.push({ x0: territory.x0, x1: textEnd, y0: territory.y0 - 1, y1: territory.y0 + 1 });
		titleSpans.set(territory.y0, [...(titleSpans.get(territory.y0) ?? []), { x0: textEnd + 1, x1: territory.x1 }]);
	}
	return { width, height, rows, cards, cardAt, zoneAt, titleSpans, textBlocks };
}

// A street stops at a card: a step between two points that lie in one card is blocked, and so is a step along a
// title line outside the stretch that its zone's text leaves free, and a vertical step through a text block.
function isOpen(map, x1, y1, x2, y2) {
	if (x2 < 0 || y2 < 0 || x2 >= map.width || y2 >= map.height) return false;
	const blocked = map.textBlocks.some(
		(b) => x1 === x2 && b.x0 <= x1 && x1 <= b.x1 && b.y0 <= Math.min(y1, y2) && Math.max(y1, y2) <= b.y1,
	);
	if (blocked) return false;
	const spans = map.titleSpans.get(y1);
	if (y1 === y2 && spans && !spans.some((s) => s.x0 <= Math.min(x1, x2) && Math.max(x1, x2) <= s.x1)) return false;
	const card = map.cardAt[y1 * map.width + x1];
	return !card || card !== map.cardAt[y2 * map.width + x2];
}

function isIntersection(map, x, y) {
	const vertical = isOpen(map, x, y, x, y - 1) || isOpen(map, x, y, x, y + 1);
	const horizontal = isOpen(map, x, y, x - 1, y) || isOpen(map, x, y, x + 1, y);
	return vertical && horizontal;
}

// The middle of a card's side, for the sides 0 top, 1 right, 2 bottom and 3 left.
function sideCenter(card, side) {
	const [cx, cy] = [(card.x0 + card.x1) / 2, (card.y0 + card.y1) / 2];
	return [
		{ x: cx, y: card.y0 },
		{ x: card.x1, y: cy },
		{ x: cx, y: card.y1 },
		{ x: card.x0, y: cy },
	][side];
}

// Every point of a route one step apart, from the corners of its data-route attribute.
function routeSteps(corners) {
	const steps = [corners[0]];
	for (let i = 1; i < corners.length; i++) {
		const [a, b] = [corners[i - 1], corners[i]];
		const length = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
		for (let k = 1; k <= length; k++) {
			steps.push({ x: a.x + Math.sign(b.x - a.x) * k, y: a.y + Math.sign(b.y - a.y) * k });
		}
	}
	return steps;
}

const directionOf = (a, b) =>
	DIRECTIONS.findIndex((d) => d.dx === Math.sign(b.x - a.x) && d.dy === Math.sign(b.y - a.y));

// The side of a card that a route's end point lies on, or -1.
function sideOfEnd(card, point) {
	return (
		[0, 1, 2, 3].find((side) => sideCenter(card, side).x === point.x && sideCenter(card, side).y === point.y) ?? -1
	);
}

// What the other routes of the edges that share a card with an edge hold: the points where each passes straight
// through, by direction, and the ports that they hold on each card side.
function otherRoutes(edges, edge) {
	const through = new Map();
	const ports = new Map();
	for (const other of edges) {
		if (other.id === edge.id) continue;
		const steps = routeSteps(other.corners);
		for (const [card, point] of [
			[other.from, steps[0]],
			[other.to, steps[steps.length - 1]],
		]) {
			const key = `${card} ${sideOfEnd(edge.map.cards.get(card), point)}`;
			ports.set(key, (ports.get(key) ?? 0) + 1);
		}
		for (const card of new Set([edge.from, edge.to])) {
			if (other.from !== card && other.to !== card) continue;
			for (let i = 1; i < steps.length - 1; i++) {
				const dir = directionOf(steps[i - 1], steps[i]);
				if (dir !== directionOf(steps[i], steps[i + 1])) continue;
				const key = `${card} ${steps[i].x} ${steps[i].y} ${dir % 2}`;
				through.set(key, (through.get(key) ?? 0) + 1);
			}
		}
	}
	return { through, ports };
}

// The cost of a route given as its steps, among the other routes.
function routeCost(edge, steps, others) {
	const map = edge.map;
	let cost = 0;
	for (let i = 1; i < steps.length - 1; i++) {
		if (isIntersection(map, steps[i].x, steps[i].y)) cost++;
		const [before, after] = [directionOf(steps[i - 1], steps[i]), directionOf(steps[i], steps[i + 1])];
		if (before !== after) cost += TURN_COST;
		else {
			for (const card of new Set([edge.from, edge.to])) {
				cost += others.through.get(`${card} ${steps[i].x} ${steps[i].y} ${1 - (before % 2)}`) ?? 0;
			}
		}
	}
	for (const [card, point] of [
		[edge.from, steps[0]],
		[edge.to, steps[steps.length - 1]],
	]) {
		const side = sideOfEnd(map.cards.get(card), point);
		if (side % 2 === 1) cost += PORT_COST * (others.ports.get(`${card} ${side}`) ?? 0);
	}
	return cost;
}

// The cheapest route of an edge, found by Dijkstra's search over a point and the direction of travel. The route stays in
// the zone of its two cards when they share one, and otherwise in their two zones and the points that no zone holds.
function cheapestRouteCost(edge, others, zoneOf) {
	const { map } = edge;
	const [from, to] = [map.cards.get(edge.from), map.cards.get(edge.to)];
	const allowed =
		zoneOf.get(edge.from) === zoneOf.get(edge.to)
			? (zone) => zone === zoneOf.get(edge.from)
			: (zone) => zone === null || zone === zoneOf.get(edge.from) || zone === zoneOf.get(edge.to);
	const goals = [0, 1, 2, 3].map((side) => sideCenter(to, side));
	const key = (x, y, dir) => (y * map.width + x) * 4 + dir;
	const best = new Map();
	const queue = [];
	// The queue is a binary heap on cost.
	const push = (cost, x, y, dir) => {
		if (cost >= (best.get(key(x, y, dir)) ?? Infinity)) return;
		best.set(key(x, y, dir), cost);
		queue.push({ cost, x, y, dir });
		for (let i = queue.length - 1; i > 0 && queue[(i - 1) >> 1].cost > queue[i].cost; i = (i - 1) >> 1) {
			[queue[(i - 1) >> 1], queue[i]] = [queue[i], queue[(i - 1) >> 1]];
		}
	};
	const pop = () => {
		const top = queue[0];
		const last = queue.pop();
		if (queue.length > 0) {
			queue[0] = last;
			for (let i = 0; ; ) {
				let least = i;
				for (const child of [2 * i + 1, 2 * i + 2]) {
					if (child < queue.length && queue[child].cost < queue[least].cost) least = child;
				}
				if (least === i) break;
				[queue[least], queue[i]] = [queue[i], queue[least]];
				i = least;
			}
		}
		return top;
	};
	const endCost = (card, side) => (side % 2 === 1 ? PORT_COST * (others.ports.get(`${card.id} ${side}`) ?? 0) : 0);
	for (let side = 0; side < 4; side++) {
		const start = sideCenter(from, side);
		push(endCost(from, side), start.x, start.y, side);
	}
	let found = Infinity;
	while (queue.length > 0) {
		const { cost, x, y, dir } = pop();
		if (cost > best.get(key(x, y, dir)) || cost >= found) continue;
		for (const next of [dir, (dir + 1) % 4, (dir + 3) % 4]) {
			const [nx, ny] = [x + DIRECTIONS[next].dx, y + DIRECTIONS[next].dy];
			if (!isOpen(map, x, y, nx, ny) || !allowed(map.zoneAt[ny * map.width + nx] ?? null)) continue;
			let nextCost = cost;
			if (next !== dir) nextCost += TURN_COST;
			else {
				for (const card of new Set([edge.from, edge.to])) {
					nextCost += others.through.get(`${card} ${x} ${y} ${1 - (dir % 2)}`) ?? 0;
				}
			}
			const goal = goals.findIndex((g) => g.x === nx && g.y === ny);
			if (goal >= 0) found = Math.min(found, nextCost + endCost(to, goal));
			else {
				if (isIntersection(map, nx, ny)) nextCost++;
				push(nextCost, nx, ny, next);
			}
		}
	}
	return found;
}

test("every drawn route costs no more than any other route of its edge among the drawn routes of the other edges", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const zoneOf = new Map((await cardBoxes()).map((card) => [card.id, card.zone]));
	const map = buildStreetMap(zoneOf);
	const edges = (
		await evaluate(`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => ({
			id: group.dataset.id,
			from: group.dataset.from,
			to: group.dataset.to,
			route: group.dataset.route,
		}))`)
	).map((edge) => ({
		...edge,
		map,
		corners: edge.route.split(" ").map((point) => {
			const [x, y] = point.split(",").map(Number);
			return { x, y };
		}),
	}));
	assert.equal(edges.length, pageData.EDGES.length);
	const wrong = [];
	for (const edge of edges) {
		const steps = routeSteps(edge.corners);
		const sides = [
			sideOfEnd(map.cards.get(edge.from), steps[0]),
			sideOfEnd(map.cards.get(edge.to), steps[steps.length - 1]),
		];
		if (sides.includes(-1)) {
			wrong.push(`${edge.id} does not start and end at the middle of a card side`);
			continue;
		}
		const blocked = steps.some((step, i) => i > 0 && !isOpen(map, steps[i - 1].x, steps[i - 1].y, step.x, step.y));
		if (blocked) {
			wrong.push(`${edge.id} runs over a blocked stretch`);
			continue;
		}
		const others = otherRoutes(edges, edge);
		const drawn = routeCost(edge, steps, others);
		const cheapest = cheapestRouteCost(edge, others, zoneOf);
		if (drawn > cheapest + 1e-9) wrong.push(`${edge.id} costs ${drawn}, but a route of ${cheapest} exists`);
	}
	assert.deepEqual(wrong, []);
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

// Each corner is drawn as a quarter circle "A r r 0 0 sweep x y" from the point r before the corner to the point r
// after it. Two corners less than 2r apart overlap, and the path draws a short line backwards between them. A corner
// shares its y with the arc's start and its x with the arc's end when the path turns from a horizontal run, and the
// other way round from a vertical run. It turns from a horizontal run exactly when the sweep flag is 1 (clockwise) and
// the arc's x and y change with the same sign, or the flag is 0 and they change with opposite signs.
test("no two neighbouring corners of an edge lie closer than twice the corner radius", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const paths = await evaluate(
		`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => ({ id: group.dataset.id, d: group.querySelector(".edge-path").getAttribute("d") }))`,
	);
	const close = [];
	for (const { id, d } of paths) {
		const commands = [...d.matchAll(/([MLA])([^MLA]*)/g)].map(([, command, args]) => {
			const numbers = args.trim().split(/[ ,]+/).map(Number);
			return { command, numbers, x: numbers[numbers.length - 2], y: numbers[numbers.length - 1] };
		});
		const corners = [];
		let radius = 0;
		commands.forEach(({ command, numbers, x, y }, i) => {
			if (command !== "A") return;
			const start = commands[i - 1];
			radius = numbers[0];
			const fromHorizontal = (numbers[4] === 1) === (x - start.x) * (y - start.y) > 0;
			corners.push(fromHorizontal ? { x, y: start.y } : { x: start.x, y });
		});
		for (let i = 1; i < corners.length; i++) {
			const gap = Math.hypot(corners[i].x - corners[i - 1].x, corners[i].y - corners[i - 1].y);
			if (gap < 2 * radius) close.push(`${id} corners ${gap} px apart`);
		}
	}
	assert.deepEqual(close, []);
});

test("edges between the same two cards draw apart", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const edges = await evaluate(`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => {
		const path = group.querySelector(".edge-path");
		const { x, y } = path.getPointAtLength(path.getTotalLength() / 2);
		return { id: group.dataset.id, cards: [group.dataset.from, group.dataset.to].sort().join(" "), middle: { x, y } };
	})`);
	const together = [];
	for (const [i, a] of edges.entries()) {
		for (const b of edges.slice(i + 1)) {
			const gap = Math.hypot(a.middle.x - b.middle.x, a.middle.y - b.middle.y);
			if (a.cards === b.cards && gap < 10) together.push(`${a.id} on ${b.id}`);
		}
	}
	assert.deepEqual(together, []);
});

// Samples each drawn path every 2 px. Two edges that cross stay within 2 px of each other for 2 or 3 samples, so 6
// samples in a row within 2 px of one other edge mean the two run along the same stretch.
test("no two edges run along the same stretch", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const edges = await sampleEdgePaths();
	const bucket = (x, y) => `${Math.floor(x / 4)} ${Math.floor(y / 4)}`;
	const samplesByBucket = new Map();
	for (const { id, points } of edges) {
		for (const { x, y } of points) {
			const key = bucket(x, y);
			if (!samplesByBucket.has(key)) samplesByBucket.set(key, []);
			samplesByBucket.get(key).push({ id, x, y });
		}
	}
	const edgesNear = ({ x, y }, ownId) => {
		const near = new Set();
		for (let dx = -1; dx <= 1; dx++) {
			for (let dy = -1; dy <= 1; dy++) {
				for (const s of samplesByBucket.get(bucket(x + dx * 4, y + dy * 4)) ?? []) {
					if (s.id !== ownId && Math.hypot(s.x - x, s.y - y) <= 2) near.add(s.id);
				}
			}
		}
		return near;
	};
	const shared = new Set();
	for (const { id, points } of edges) {
		const runs = new Map();
		for (const point of points) {
			const near = edgesNear(point, id);
			for (const other of runs.keys()) if (!near.has(other)) runs.delete(other);
			for (const other of near) {
				runs.set(other, (runs.get(other) ?? 0) + 1);
				if (runs.get(other) >= 6) shared.add([id, other].sort().join(" with "));
			}
		}
	}
	assert.deepEqual([...shared], []);
});

// Returns each drawn edge's id, its two cards and the points its path's commands end at, from the first port to the last.
function edgePolylines() {
	return evaluate(`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => {
		const d = group.querySelector(".edge-path").getAttribute("d");
		const points = d.split(/(?=[MLA])/).map((command) => {
			const numbers = command.match(/-?[0-9.]+/g).map(Number);
			return { x: numbers[numbers.length - 2], y: numbers[numbers.length - 1] };
		});
		return { id: group.dataset.id, from: group.dataset.from, to: group.dataset.to, points };
	})`);
}

// The points where two polylines cross, with crossings less than 20 px apart counted once. A crossing at a vertex is
// found on both segments that meet there.
function crossingPoints(a, b) {
	const side = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
	const found = [];
	for (let i = 0; i + 1 < a.length; i++) {
		for (let j = 0; j + 1 < b.length; j++) {
			const [p, q, r, s] = [a[i], a[i + 1], b[j], b[j + 1]];
			if (side(p, q, r) * side(p, q, s) > 0 || side(r, s, p) * side(r, s, q) > 0) continue;
			const t =
				((r.x - p.x) * (s.y - r.y) - (r.y - p.y) * (s.x - r.x)) /
				((q.x - p.x) * (s.y - r.y) - (q.y - p.y) * (s.x - r.x));
			if (Number.isNaN(t)) continue;
			const point = { x: p.x + t * (q.x - p.x), y: p.y + t * (q.y - p.y) };
			if (found.every((other) => Math.hypot(other.x - point.x, other.y - point.y) >= 20)) found.push(point);
		}
	}
	return found;
}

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
	const lists = await evaluate(
		`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => ({ id: group.dataset.id, lanes: group.dataset.lanes }))`,
	);
	const runs = lists.flatMap(({ id, lanes }) =>
		lanes.split(" ").map((run) => {
			const [, street, lo, hi, lane] = run
				.match(/^(\w+):(\d+)-(\d+):(\d+)$/)
				.map((part, i) => (i < 2 ? part : Number(part)));
			return { id, street, lo, hi, lane };
		}),
	);
	const meet = (a, b) => a.lo <= b.hi && b.lo <= a.hi;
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
	const distanceToBorder = (card, { x, y }) => {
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

// The arrowhead sits on the last stretch of the path. A corner right next to the card puts it over the curve, so each
// edge leaves and enters its cards along a straight line of at least one unit, 30 px.
test("each edge leaves and enters its cards along a straight line of at least 30 px", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const paths = await evaluate(
		`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => ({ id: group.dataset.id, d: group.querySelector(".edge-path").getAttribute("d") }))`,
	);
	const short = [];
	for (const { id, d } of paths) {
		const commands = [...d.matchAll(/([MLA])([^MLA]*)/g)].map(([, command, args]) => {
			const [x, y] = args.trim().split(/[ ,]+/).slice(-2).map(Number);
			return { command, x, y };
		});
		const run = (from, to) => (to.command === "L" ? Math.hypot(to.x - from.x, to.y - from.y) : 0);
		const last = commands.length - 1;
		if (run(commands[0], commands[1]) < 30) short.push(`${id} leaves`);
		if (run(commands[last - 1], commands[last]) < 30) short.push(`${id} enters`);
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
	const labels = await evaluate(EDGE_LABELS);
	const off = labels.filter((label) => !onStraightStretch(label)).map((label) => label.id);
	assert.deepEqual(off, []);
});

// Two cards of one zone with an edge each way that sit, or can sit, side by side in one map row: the ids of the two
// edges, the id of the card to move and the slot it moves to. A pair that already sits side by side comes first, with
// no card to move and no slot. Otherwise the second card moves into an empty slot of its zone beside the first card.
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
async function samplesUnderLabels() {
	const [labels, edges] = await Promise.all([evaluate(EDGE_LABELS), sampleEdgePaths()]);
	return labels.map((label) => {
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
	const sideOf = (point, box) => {
		const levelWithSides = point.y > box.top && point.y < box.bottom;
		const levelWithTopAndBottom = point.x > box.left && point.x < box.right;
		if (levelWithSides && levelWithTopAndBottom) return "inside";
		if (levelWithSides) return point.x <= box.left ? "left" : "right";
		if (levelWithTopAndBottom) return point.y <= box.top ? "top" : "bottom";
		return "corner";
	};
	const outside = (point, box) =>
		Math.max(box.left - point.x, point.x - box.right, box.top - point.y, point.y - box.bottom);
	const lineOf = (box, side) =>
		({ left: ["x", box.left], right: ["x", box.right], top: ["y", box.top], bottom: ["y", box.bottom] })[side];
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
			const [axis, line] = lineOf(box, side);
			if (!corners.filter((corner) => corner !== tip).every((corner) => Math.abs(corner[axis] - line) < 0.5))
				faults.push(`${id}: the ${side} triangle's base is off the label's border`);
			const gap = Math.min(...samples.map((point) => Math.hypot(point.x - tip.x, point.y - tip.y)));
			if (gap > 1) faults.push(`${id}: the ${side} triangle's tip is ${gap.toFixed(2)} px from its edge`);
		}
		const sorted = (sides) => [...sides].sort().join(" and ");
		if (sorted(marked) !== sorted(through))
			faults.push(
				`${id}: its edge passes through ${sorted(through) || "no side"}, its triangles sit on ${sorted(marked) || "no side"}`,
			);
	}
	assert.deepEqual(faults, []);
});

function mouse(type, { x, y }) {
	const pressing = type !== "mouseMoved";
	return devtools.send("Input.dispatchMouseEvent", {
		type,
		x,
		y,
		button: pressing ? "left" : "none",
		clickCount: pressing ? 1 : 0,
	});
}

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
	const edgeEvent = (type) =>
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
	const hover = (type) =>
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
	assert.equal(await text("#inspTitle"), "claude-config: workflow and configuration, at commit 6248ba6");
});

// "#3fb950" becomes "rgb(63, 185, 80)", the form getComputedStyle() returns.
function rgbOfHex(hex) {
	const [r, g, b] = hex.match(/[0-9a-f]{2}/gi).map((pair) => parseInt(pair, 16));
	return `rgb(${r}, ${g}, ${b})`;
}

// The .legend-row elements of the overview inspector section with this title.
function inspectorRows(title) {
	return `[...document.querySelectorAll("#inspBody .insp-section")]
		.find((section) => section.querySelector(".insp-section-title")?.textContent === ${JSON.stringify(title)})
		.querySelectorAll(".legend-row")`;
}

test("the overview inspector lists each node type in its color and each category in the line style of its drawn edges", async () => {
	await showGraphWithNothingSelected();
	const swatches = await evaluate(`[...${inspectorRows("Node types")}].map((row) => ({
		name: row.querySelector(".legend-name").textContent,
		color: getComputedStyle(row.querySelector(".legend-dot")).backgroundColor,
	}))`);
	assert.deepEqual(
		swatches,
		Object.entries(pageData.NODE_COLORS).map(([name, hex]) => ({ name, color: rgbOfHex(hex) })),
	);

	const lineStyle = (path) => `(() => {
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

// Chromium resets ScriptDuration, in seconds, on each navigation, so after each load it holds that load's script time.
test("the median page-script time over 7 reloads is at most 500 ms", async () => {
	await devtools.send("Performance.enable");
	const times = [];
	for (let k = 0; k < 7; k++) {
		await loadPage(PAGE_URL.href);
		const { metrics } = await devtools.send("Performance.getMetrics");
		times.push(metrics.find((m) => m.name === "ScriptDuration").value * 1000);
	}
	await devtools.send("Performance.disable");
	const median = times.sort((a, b) => a - b)[3];
	assert.ok(
		median <= 500,
		`median ${median.toFixed(0)} ms over the reloads ${times.map((t) => t.toFixed(0)).join(", ")} ms`,
	);
});
