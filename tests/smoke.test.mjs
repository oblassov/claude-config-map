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
});

async function loadPage(url) {
	let stopListening;
	const loaded = new Promise((resolve) => {
		stopListening = devtools.on((msg) => msg.method === "Page.loadEventFired" && resolve());
	});
	await devtools.send("Page.navigate", { url });
	await loaded;
	stopListening();
}

// Loads a copy of the page that runs the JavaScript statements `edit` on the data just before init(), and returns the
// errors the copy reported. It then loads the real page again, and the copy's errors leave pageErrors.
async function loadPageWithData(edit) {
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
		return pageErrors.splice(start);
	} finally {
		await loadPage(PAGE_URL.href);
	}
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
	const errors = await loadPageWithData(`EDGES.find((e) => e.id === "e01").to = "aliases";`);
	const expected = `edge "e01" runs from node "aliases" to itself`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

test("the page reports a node whose zone names no zone", async () => {
	const errors = await loadPageWithData(`NODES.find((n) => n.id === "aliases").zone = "z9";`);
	const expected = `node "aliases" names no zone "z9"`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

test("the page reports two nodes sharing a cell", async () => {
	const errors = await loadPageWithData(`
		const frame = NODES.find((n) => n.id === "skill-frame");
		Object.assign(NODES.find((n) => n.id === "skill-prospect"), { col: frame.col, row: frame.row });
	`);
	const expected = `nodes "skill-frame" and "skill-prospect" share a cell`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

test("the page reports two zones whose regions share a cell", async () => {
	const errors = await loadPageWithData(
		`Object.assign(NODES.find((n) => n.id === "art-gitignore"), { col: 12, row: 18 });`,
	);
	const expected = `zones "z4" and "z6" share a cell`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

// Drawing an empty zone wrote NaN and Infinity into SVG attributes, and Chromium reported each one as an error.
test("the page reports a zone with no nodes and no other error", async () => {
	const errors = await loadPageWithData(`ZONES.push({ id: "empty", title: "EMPTY", sub: "no nodes" });`);
	assert.deepEqual(errors, [`zone "empty" has no nodes`]);
});

// Routing throws on an edge whose card is missing, so the data checks must run before it to name the renamed node.
test("the page reports a renamed node's old id in journey steps, even though its edges then throw", async () => {
	const errors = await loadPageWithData(`
		const frame = nodeMap.get("skill-frame");
		nodeMap.delete("skill-frame");
		frame.id = "skill-framing";
		nodeMap.set(frame.id, frame);
	`);
	const named = errors.filter((message) => message.endsWith(`names no node "skill-frame"`));
	assert.ok(named.length > 0, `no journey step names "skill-frame" among:\n${errors.join("\n")}`);
});

// Moves aliases, a card of 4 columns by 2 rows, into open space at column 60, row 4, and encloses it in a ring of
// four cards one empty cell away. Its ports stay free, but no lane leads out of the ring.
const RING_AROUND_ALIASES = `
	const aliases = NODES.find((n) => n.id === "aliases");
	Object.assign(aliases, { col: 60, row: 4 });
	for (const [id, col, row, cols, rows] of [
		["ring-top", 58, 2, 8, 1],
		["ring-bottom", 58, 7, 8, 1],
		["ring-left", 58, 3, 1, 4],
		["ring-right", 65, 3, 1, 4],
	]) {
		const ring = { ...aliases, id, col, row, cols, rows };
		NODES.push(ring);
		nodeMap.set(id, ring);
	}
`;

test("the page reports an edge that finds no free lane", async () => {
	const errors = await loadPageWithData(RING_AROUND_ALIASES);
	const expected = `edge "e01" finds no free lane from "aliases" to "profile-ro"`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
});

// A card has one port per 30 px unit along each side: 3 per column on the top and bottom, 2 per row on the left and
// right. Each edge from aliases to a ring card runs straight across the empty cell to the facing side, so one edge
// per port uses every port, and the next edge finds none.
test("the page reports an edge that finds no free port", async () => {
	const errors = await loadPageWithData(`${RING_AROUND_ALIASES}
		const targets = [
			...Array(aliases.cols * 3).fill("ring-top"),
			...Array(aliases.cols * 3).fill("ring-bottom"),
			...Array(aliases.rows * 2).fill("ring-left"),
			...Array(aliases.rows * 2).fill("ring-right"),
			"ring-top",
		];
		targets.forEach((to, k) => EDGES.push({ id: "x" + (k + 1), from: "aliases", to, cat: "flow", label: "", detail: "" }));
	`);
	// aliases is 4 columns by 2 rows, so it has 12 + 12 + 4 + 4 = 32 ports, and edge x33 is one more.
	const expected = `edge "x33" finds no free port on card "aliases"`;
	assert.ok(errors.includes(expected), `no "${expected}" among:\n${errors.join("\n")}`);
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
	const node = `#nodesLayer .node-group[data-id="skill-frame"]`;
	await assertNoErrorsDuring(() => dispatchClick(node));
	assert.equal(await text("#inspTitle"), await text(`${node} .node-title`));
});

test("clicking a relation chip shows the node at its other end", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	await assertNoErrorsDuring(() => dispatchClick(`#nodesLayer .node-group[data-id="skill-frame"]`));
	const target = await text("#inspBody .rel-chip .rel-chip-target");
	await assertNoErrorsDuring(() => click("#inspBody .rel-chip"));
	assert.equal(await text("#inspTitle"), target.replace(/^[→←] /, ""));
});

test("Escape restores the overview inspector", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const node = `#nodesLayer .node-group[data-id="skill-frame"]`;
	await assertNoErrorsDuring(() => dispatchClick(node));
	assert.equal(await text("#inspTitle"), await text(`${node} .node-title`), "the node click selected nothing");
	await assertNoErrorsDuring(() =>
		evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`),
	);
	assert.equal(await text("#inspTitle"), "claude-config Overview");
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

// A grid cell is 90 px wide and 60 px tall.
test("every card's position and size are whole multiples of the cell size", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const offGrid = (await cardBoxes()).filter(
		(card) =>
			card.left % 90 !== 0 ||
			(card.right - card.left) % 90 !== 0 ||
			card.top % 60 !== 0 ||
			(card.bottom - card.top) % 60 !== 0,
	);
	assert.deepEqual(
		offGrid.map((card) => card.id),
		[],
	);
});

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
	assert.deepEqual(misplaced, { zones: 6, found: [] });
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

// Most cards of a zone share one size, and one or two cards that need more room share a larger one.
test("each zone has at most two card sizes, and at most two cards have the larger one", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const sizesByZone = {};
	for (const card of await cardBoxes()) {
		const size = `${card.right - card.left} x ${card.bottom - card.top}`;
		const sizes = (sizesByZone[card.zone] ??= {});
		sizes[size] = (sizes[size] ?? 0) + 1;
	}
	const area = (size) => size.split(" x ").reduce((w, h) => w * h);
	const broken = Object.entries(sizesByZone).filter(([, sizes]) => {
		const bySize = Object.keys(sizes).sort((a, b) => area(a) - area(b));
		return bySize.length > 2 || (bySize.length === 2 && sizes[bySize[1]] > 2);
	});
	assert.deepEqual(broken, []);
});

// The smallest card is 4 columns by 2 rows: 360 x 120 px.
test("every card is at least 4 columns wide and 2 rows tall", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const small = (await cardBoxes()).filter((card) => card.right - card.left < 360 || card.bottom - card.top < 120);
	assert.deepEqual(
		small.map((card) => card.id),
		[],
	);
});

// Zones side by side line up at the top or the bottom, and stacked zones at the left or the right. The top zone, which
// shares rows with no other zone, may instead be centered on the canvas, within half a cell (45 px).
test("zones that share rows or columns line up along one side, or the top zone is centered", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const zones = await evaluate(`[...document.querySelectorAll("#zonesLayer .zone-group")].map((group) => {
		const box = group.querySelector(".zone-rect").getBBox();
		return { id: group.dataset.id, left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height };
	})`);
	const canvasCenter = await evaluate(
		`(({ x, width }) => x + width / 2)(document.getElementById("graphSvg").viewBox.baseVal)`,
	);
	const shareRows = (a, b) => a.top < b.bottom && b.top < a.bottom;
	const top = zones.reduce((a, b) => (b.top < a.top ? b : a));
	const topIsCentered =
		zones.every((zone) => zone === top || !shareRows(top, zone)) &&
		Math.abs((top.left + top.right) / 2 - canvasCenter) <= 45;
	const misaligned = [];
	for (const [i, a] of zones.entries()) {
		for (const b of zones.slice(i + 1)) {
			const shareColumns = a.left < b.right && b.left < a.right;
			const centeredOnTop = topIsCentered && (a === top || b === top);
			if (shareRows(a, b) && a.top !== b.top && a.bottom !== b.bottom)
				misaligned.push(`${a.id} and ${b.id} share rows`);
			if (shareColumns && !centeredOnTop && a.left !== b.left && a.right !== b.right)
				misaligned.push(`${a.id} and ${b.id} share columns`);
		}
	}
	assert.deepEqual(misaligned, []);
});

test("the pipeline skills from /frame to /ship read in order, left to right or top to bottom", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = new Map((await cardBoxes()).map((card) => [card.id, card]));
	const pipeline = ["skill-frame", "skill-prospect", "clear", "skill-implement", "review", "skill-ship"];
	const outOfOrder = [];
	for (let i = 1; i < pipeline.length; i++) {
		const before = cards.get(pipeline[i - 1]);
		const card = cards.get(pipeline[i]);
		const rightInRow = card.top === before.top && card.left >= before.right;
		const below = card.top >= before.bottom;
		if (!rightInRow && !below) outOfOrder.push(`${card.id} after ${before.id}`);
	}
	assert.deepEqual(outOfOrder, []);
});

test("human, Ad-hoc Request and /retro share a row", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const tops = Object.fromEntries(
		(await cardBoxes())
			.filter((card) => ["human", "adhoc", "skill-retro"].includes(card.id))
			.map((card) => [card.id, card.top]),
	);
	assert.deepEqual(tops, { human: tops.human, adhoc: tops.human, "skill-retro": tops.human });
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

// Returns each zone's id and its outline's rectangle as drawn.
function zoneBoxes() {
	return evaluate(`[...document.querySelectorAll("#zonesLayer .zone-group")].map((group) => {
		const { x, y, width, height } = group.querySelector(".zone-rect").getBBox();
		return { id: group.dataset.id, left: x, top: y, right: x + width, bottom: y + height };
	})`);
}

// The gap between two rectangles: the larger of their horizontal and vertical gaps, negative when they overlap.
function gapBetween(a, b) {
	return Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom);
}

test("no two cards, no two zone outlines, and no card and another zone's outline are closer than 1200 px", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = await cardBoxes();
	const zones = await zoneBoxes();
	const close = [];
	for (const [i, a] of cards.entries()) {
		for (const b of cards.slice(i + 1)) if (gapBetween(a, b) < 1200) close.push(`${a.id} and ${b.id}`);
		for (const zone of zones)
			if (zone.id !== a.zone && gapBetween(a, zone) < 1200) close.push(`${a.id} and ${zone.id}`);
	}
	for (const [i, a] of zones.entries()) {
		for (const b of zones.slice(i + 1)) if (gapBetween(a, b) < 1200) close.push(`${a.id} and ${b.id}`);
	}
	assert.deepEqual(close, []);
});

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
			if (a.cards === b.cards && gap < 12) together.push(`${a.id} on ${b.id}`);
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

test("no two edges cross more than once", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const edges = await edgePolylines();
	const twice = [];
	for (const [i, a] of edges.entries()) {
		for (const b of edges.slice(i + 1)) {
			if (crossingPoints(a.points, b.points).length > 1) twice.push(`${a.id} with ${b.id}`);
		}
	}
	assert.deepEqual(twice, []);
});

// The longest drawn path of the shipped layout is 1.33 times the gap between its two cards. The limit leaves margin
// above it and catches a detour such as a path around a card or along the far side of a zone.
const DETOUR_LIMIT = 1.5;

test("no edge's drawn path is much longer than the grid distance between its cards", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = new Map((await cardBoxes()).map((card) => [card.id, card]));
	const lengths = await evaluate(`[...document.querySelectorAll("#edgesLayer .edge-group")].map((group) => ({
		id: group.dataset.id,
		from: group.dataset.from,
		to: group.dataset.to,
		length: group.querySelector(".edge-path").getTotalLength(),
	}))`);
	const detours = [];
	for (const { id, from, to, length } of lengths) {
		const [a, b] = [cards.get(from), cards.get(to)];
		const distance = Math.max(0, a.left - b.right, b.left - a.right) + Math.max(0, a.top - b.bottom, b.top - a.bottom);
		if (length > DETOUR_LIMIT * distance)
			detours.push(`${id}: ${Math.round(length)} px for a distance of ${distance} px`);
	}
	assert.deepEqual(detours, []);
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

test("no leader line crosses a card", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const cards = await cardBoxes();
	const leaders = await evaluate(`[...document.querySelectorAll("#edgeLabelsLayer .edge-label-leader")].map((line) => ({
		id: line.closest(".edge-label-group").dataset.id,
		from: { x: line.x1.baseVal.value, y: line.y1.baseVal.value },
		to: { x: line.x2.baseVal.value, y: line.y2.baseVal.value },
	}))`);
	const crossings = new Set();
	for (const { id, from, to } of leaders) {
		const length = Math.hypot(to.x - from.x, to.y - from.y);
		const steps = Math.ceil(length / 2);
		for (let k = 0; k <= steps; k++) {
			const point = { x: from.x + ((to.x - from.x) * k) / steps, y: from.y + ((to.y - from.y) * k) / steps };
			for (const card of cards) if (strictlyInside(point, card)) crossings.add(`${id} over ${card.id}`);
		}
	}
	assert.deepEqual([...crossings], []);
});

// Samples every 0.5 px rather than every 2 px, so the sampling gap stays well inside the 1 px tolerance.
test("each leader line starts on its edge's drawn path, within 1 px", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const offPath =
		await evaluate(`[...document.querySelectorAll("#edgeLabelsLayer .edge-label-leader")].flatMap((line) => {
		const id = line.closest(".edge-label-group").dataset.id;
		const path = document.querySelector('#edgesLayer .edge-group[data-id="' + id + '"] .edge-path');
		const start = { x: line.x1.baseVal.value, y: line.y1.baseVal.value };
		const length = path.getTotalLength();
		let nearest = Infinity;
		for (let at = 0; at <= length; at += 0.5) {
			const point = path.getPointAtLength(at);
			nearest = Math.min(nearest, Math.hypot(point.x - start.x, point.y - start.y));
		}
		return nearest <= 1 ? [] : [id + " starts " + nearest.toFixed(2) + " px from its path"];
	})`);
	assert.deepEqual(offPath, []);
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

async function mermaidEdgeLabels() {
	const markdown = await text("#mdContent");
	return markdown
		.split("\n")
		.map((line) => line.match(MERMAID_EDGE_LINE)?.[1])
		.filter((label) => label !== undefined);
}

test("workflow.md Mermaid edge labels are the Relation Matrix labels", async () => {
	const matrixLabels = await evaluate(
		`[...document.querySelectorAll("#matrixBody tr td:nth-child(4)")].map((td) => td.textContent)`,
	);
	const mermaidLabels = (await mermaidEdgeLabels()).map((label) =>
		label.replaceAll("#lt;", "<").replaceAll("#gt;", ">").replaceAll("#quot;", '"').replaceAll("#35;", "#"),
	);
	assert.deepEqual(mermaidLabels.sort(), matrixLabels.sort());
});

test("workflow.md Mermaid block has one edge line per edge", async () => {
	const { edges } = await badgeCounts();
	assert.equal((await mermaidEdgeLabels()).length, edges);
});

test("workflow.md export has no replacement characters", async () => {
	assert.equal((await text("#mdContent")).includes("\uFFFD"), false);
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
	await click(`.nav-tab[data-view="graph"]`);
	// The first .node-meta of a node is its "N rel" count; the last one is the meta line.
	const canvasMeta = await evaluate(
		`[...document.querySelectorAll("#nodesLayer .node-group")].map((g) => [g.dataset.id, [...g.querySelectorAll(".node-meta")].at(-1).textContent])`,
	);
	const truncated = canvasMeta.filter(([, shown]) => shown.endsWith("…"));
	assert.ok(truncated.length > 0, "the canvas truncates no meta line, so this test checks nothing");
	for (const [nodeId, shown] of truncated) {
		await assertNoErrorsDuring(() => dispatchClick(`#nodesLayer .node-group[data-id="${nodeId}"]`));
		const full = await text("#inspBody .insp-meta");
		assert.ok(
			full.startsWith(shown.slice(0, -1)) && full.length > shown.length - 1,
			`${nodeId} shows "${shown}" on the canvas and "${full}" in the inspector`,
		);
	}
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
test("the median page-script time over 7 reloads is at most 200 ms", async () => {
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
		median <= 200,
		`median ${median.toFixed(0)} ms over the reloads ${times.map((t) => t.toFixed(0)).join(", ")} ms`,
	);
});
