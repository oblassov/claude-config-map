// Edge-hover test, second half: moves the real pointer over every edge of the second half of the edges and its label,
// and checks that the highlight clears on leaving. It has its own file so that it runs in its own Chromium, in parallel
// with the smoke tests and the first half. Chromium needs sockets that the Claude Code sandbox blocks, so run it
// outside it.
import { test, before, after } from "node:test";
import { checkEdgeHover } from "./edge-hover.mjs";
import { pageData, startBrowser, stopBrowser } from "./browser.mjs";

before(startBrowser);
after(stopBrowser);

test("an edge highlight clears when the pointer leaves the edge or its label, on every edge of the second half", async () => {
	const half = Math.ceil(pageData.EDGES.length / 2);
	await checkEdgeHover(pageData.EDGES.slice(half));
});
