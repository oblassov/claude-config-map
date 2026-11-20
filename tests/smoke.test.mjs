// Smoke tests: load the page in headless Chromium and drive it through its own controls, over the Chrome
// DevTools Protocol. Chromium needs sockets that the Claude Code sandbox blocks, so run these outside it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PAGE_URL = new URL("../workflow-lean-architecture.html", import.meta.url).href;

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
		on(listener) {
			listeners.push(listener);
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
	const { result, exceptionDetails } = await devtools.send("Runtime.evaluate", { expression, returnByValue: true });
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
	const loaded = new Promise((resolve) => devtools.on((msg) => msg.method === "Page.loadEventFired" && resolve()));
	await devtools.send("Page.navigate", { url: PAGE_URL });
	await loaded;
});

after(async () => {
	devtools?.close();
	if (chromium && chromium.exitCode === null) {
		// Chromium keeps writing to its profile until it exits, so the profile can only be removed afterwards.
		const exited = new Promise((resolve) => chromium.once("exit", resolve));
		chromium.kill();
		await exited;
	}
	if (profileDir) await rm(profileDir, { recursive: true, force: true });
});

test("page loads without errors", () => {
	assert.deepEqual(pageErrors, [], "the page reported errors while loading");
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
	const node = `#nodesLayer .node-group[data-id="skill-blueprint"]`;
	await assertNoErrorsDuring(() => dispatchClick(node));
	assert.equal(await text("#inspTitle"), await text(`${node} .node-title`));
});

test("clicking a relation chip shows the node at its other end", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	await assertNoErrorsDuring(() => dispatchClick(`#nodesLayer .node-group[data-id="skill-blueprint"]`));
	const target = await text("#inspBody .rel-chip .rel-chip-target");
	await assertNoErrorsDuring(() => click("#inspBody .rel-chip"));
	assert.equal(await text("#inspTitle"), target.replace(/^[→←] /, ""));
});

test("Escape restores the overview inspector", async () => {
	await click(`.nav-tab[data-view="graph"]`);
	const node = `#nodesLayer .node-group[data-id="skill-blueprint"]`;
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
