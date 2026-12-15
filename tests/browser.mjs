// The browser harness of the tests: it starts headless Chromium, connects to it over the Chrome DevTools Protocol and
// drives the page. Chromium needs sockets that the Claude Code sandbox blocks, so run the tests outside it. A test file
// calls startBrowser() from its own `before` hook and stopBrowser() from its own `after` hook.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PAGE_URL = new URL("../workflow-lean-architecture.html", import.meta.url);

/**
 * One node of the page's NODES. `x`, `y`, `w` and `h` are the pixels that layOutPage() writes.
 * @typedef {object} Node
 * @property {string} id
 * @property {string} zone
 * @property {string} type
 * @property {string} badge
 * @property {string} title
 * @property {string} subtitle
 * @property {string} meta
 * @property {string} path
 * @property {number} col
 * @property {number} row
 * @property {string} summary
 * @property {string[]} rules
 * @property {number} x
 * @property {number} y
 * @property {number} w
 * @property {number} h
 */
/**
 * @typedef {object} Edge
 * @property {string} id
 * @property {string} from
 * @property {string} to
 * @property {string} cat
 * @property {string} label
 * @property {string} detail
 */
/**
 * @typedef {object} Zone
 * @property {string} id
 * @property {string} title
 * @property {string} sub
 */
/**
 * @typedef {object} Step
 * @property {string} tag
 * @property {string} title
 * @property {string} desc
 * @property {string} guardrail
 * @property {string[]} nodes
 * @property {string[]} edges
 */
/**
 * @typedef {object} Journey
 * @property {string} id
 * @property {string} name
 * @property {Step[]} steps
 */
/**
 * What startBrowser() reads from the page script: its data and the constants the tests compare against.
 * @typedef {object} PageData
 * @property {Record<string, { dark: string, light: string }>} NODE_COLORS
 * @property {Record<string, { label: string, color: string, desc: string }>} EDGE_CATEGORIES
 * @property {Node[]} NODES
 * @property {Edge[]} EDGES
 * @property {Zone[]} ZONES
 * @property {Journey[]} JOURNEYS
 * @property {Record<string, string>} MERMAID_IDS
 * @property {number} REROUTE_ROUNDS
 * @property {number} LANE
 * @property {number} MIN_PORT_RUN
 * @property {number} EDGE_HOVER_GRACE_MS
 * @property {number} FIT_MARGIN
 * @property {number} FIT_MAX_SCALE
 */
/**
 * What connectToPage() returns. A DevTools Protocol result and message are JSON that the browser sends.
 * @typedef {object} DevTools
 * @property {(method: string, params?: object) => Promise<any>} send
 * @property {(listener: (msg: any) => void) => () => void} on Returns a function that removes the listener again.
 * @property {() => void} close
 */

/** @typedef {{ x: number, y: number }} Point */
/** @typedef {{ left: number, top: number, right: number, bottom: number }} Box */
/** @typedef {"left" | "right" | "top" | "bottom"} Side */
/** @typedef {{ width: number, height: number }} WindowSize */
/** @typedef {{ id: string, from: string, to: string, points: Point[] }} SampledEdge */

/** @type {import("node:child_process").ChildProcess | undefined} */
let chromium;
/** @type {string | undefined} */
let profileDir;
// An importing file cannot assign to an exported binding, so startBrowser() fills these objects in place.
export const devtools = /** @type {DevTools} */ ({});
/** @type {string[]} */
export const pageErrors = [];
// The page's data, read once by startBrowser().
export const pageData = /** @type {PageData} */ ({});

/** @param {string} userDataDir */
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

/**
 * @param {string} browserUrl
 * @returns {Promise<DevTools>}
 */
async function connectToPage(browserUrl) {
	const { host } = new URL(browserUrl);
	const targets = await (await fetch(`http://${host}/json/list`)).json();
	const page = targets.find((/** @type {{ type: string }} */ t) => t.type === "page");
	if (!page) throw new Error(`chromium at ${host} has no page target`);

	const ws = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve);
		ws.addEventListener("error", () => reject(new Error(`cannot connect to ${page.webSocketDebuggerUrl}`)));
	});

	let nextId = 1;
	const pending = new Map();
	/** @type {((msg: any) => void)[]} */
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

/** @param {any} msg */
function recordPageErrors(msg) {
	if (msg.method === "Runtime.exceptionThrown") {
		const details = msg.params.exceptionDetails;
		pageErrors.push(details.exception?.description ?? details.text);
	} else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
		pageErrors.push(
			msg.params.args
				.map((/** @type {{ value?: unknown, description?: string }} */ arg) => arg.value ?? arg.description)
				.join(" "),
		);
	} else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
		pageErrors.push(msg.params.entry.text);
	}
}

export async function startBrowser() {
	profileDir = await mkdtemp(join(tmpdir(), "smoke-chromium-"));
	const launched = await launchChromium(profileDir);
	chromium = launched.proc;
	Object.assign(devtools, await connectToPage(launched.browserUrl));
	devtools.on(recordPageErrors);
	await devtools.send("Runtime.enable");
	await devtools.send("Log.enable");
	await devtools.send("Page.enable");
	await loadPage(PAGE_URL.href);
	// The data lives inside the page script's function, so a copy of the page hands it out on window.
	const { value } = await loadPageCopy(
		"window.pageData = { NODE_COLORS, EDGE_CATEGORIES, NODES, EDGES, ZONES, JOURNEYS, MERMAID_IDS, REROUTE_ROUNDS, LANE, MIN_PORT_RUN, EDGE_HOVER_GRACE_MS, FIT_MARGIN, FIT_MAX_SCALE };",
		"window.pageData",
	);
	Object.assign(pageData, value);
}

export async function stopBrowser() {
	devtools.close?.();
	if (chromium && chromium.exitCode === null) {
		// Chromium keeps writing to its profile until it exits, so the profile can only be removed afterwards.
		const exited = new Promise((resolve) => chromium.once("exit", resolve));
		chromium.kill();
		await exited;
	}
	// Chromium's child processes may still write to the profile for a moment after it exits.
	if (profileDir) await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** @param {string} url */
export async function loadPage(url) {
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
/**
 * @param {string} edit
 * @param {string} read
 */
export async function loadPageCopy(edit, read) {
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

/** @param {string} expression */
export async function evaluate(expression) {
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

/** @param {string} selector */
export function click(selector) {
	return evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

/**
 * @param {"mouseMoved" | "mousePressed" | "mouseReleased"} type
 * @param {{ x: number, y: number }} point
 */
export function mouse(type, { x, y }) {
	const pressing = type !== "mouseMoved";
	return devtools.send("Input.dispatchMouseEvent", {
		type,
		x,
		y,
		button: pressing ? "left" : "none",
		clickCount: pressing ? 1 : 0,
	});
}

// A matrix node button zooms the canvas onto its node, so the view is fitted to the whole canvas again.
export async function showGraphWithNothingSelected() {
	await click(`.nav-tab[data-view="graph"]`);
	await click("#fitBtn");
	await evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
}

// Opens the Journey Walkthrough tab and waits until the canvas stops changing size. The inspector drawer changes its
// width over 0.2 s after the window resizes, and the canvas follows it.
export async function openJourneyTabOnSettledCanvas() {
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

// Polls until the page's value of `expression` equals `expected`, or 2 s pass, and returns the last value read. The
// page fades labels over 0.16 s and ends an edge hover after a short delay, so the new state is not instant.
/**
 * @param {string} expression
 * @param {unknown} expected
 */
export async function valueAfterSettling(expression, expected) {
	let value = await evaluate(expression);
	for (let waited = 0; value !== expected && waited < 2000; waited += 25) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		value = await evaluate(expression);
	}
	return value;
}

/** @param {() => Promise<unknown>} action */
export async function assertNoErrorsDuring(action) {
	const start = pageErrors.length;
	await action();
	assert.deepEqual(pageErrors.slice(start), [], "the page reported errors");
}

// Returns each drawn edge's id, its two cards and a point every 2 px along its path.
/** @returns {Promise<SampledEdge[]>} */
export function sampleEdgePaths() {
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

// Runs `action` with the window emulated at `width` by `height` px, and then ends the emulation.
/**
 * @param {number} width
 * @param {number} height
 * @param {() => Promise<unknown>} action
 */
export async function atWindowSize(width, height, action) {
	await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
	try {
		await action();
	} finally {
		await devtools.send("Emulation.clearDeviceMetricsOverride");
	}
}
