// Edge-hover test: moves the real pointer over every edge and its label, and checks that the highlight clears on
// leaving. It has its own file so that it runs in its own Chromium, in parallel with the smoke tests. Chromium needs
// sockets that the Claude Code sandbox blocks, so run it outside it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
	click,
	evaluate,
	mouse,
	pageData,
	showGraphWithNothingSelected,
	startBrowser,
	stopBrowser,
	valueAfterSettling,
} from "./browser.mjs";

before(startBrowser);
after(stopBrowser);

// Synthetic mouseenter events cannot show a stuck highlight, so the test moves the real pointer. For each edge it makes
// two moves from a point of the edge's hit path off its label: one straight to empty canvas, which checks the edge's
// leave, and one onto its label and then to empty canvas, which checks the label's leave. Each move alone would pass
// with the other leave broken. The zoom buttons may cover a whole label. The test then skips that label's move, and it
// fails when no label gets the move, so that it cannot pass without checking a label's leave.
test("an edge highlight clears when the pointer leaves the edge or its label, on every edge", async () => {
	await showGraphWithNothingSelected();
	// In the narrow test window a selection opens the inspector over the canvas, and Escape leaves it open.
	const inspectorIsOpen = `!document.getElementById("inspector").classList.contains("collapsed")`;
	if (await evaluate(inspectorIsOpen)) await click("#closeInspectorBtn");
	await valueAfterSettling(`document.getAnimations().length`, 0);
	const { targets, empty } = await evaluate(`(() => {
		const inWindow = ({ x, y }) => x > 0 && y > 0 && x < innerWidth && y < innerHeight;
		const targets = {};
		for (const group of document.querySelectorAll("#edgesLayer .edge-group")) {
			const id = group.dataset.id;
			const label = document.querySelector(\`#edgeLabelsLayer .edge-label-group[data-id="\${id}"] .edge-label-bg\`).getBoundingClientRect();
			const offLabel = ({ x, y }) => x < label.left || x > label.right || y < label.top || y > label.bottom;
			const hit = group.querySelector(".edge-hit");
			const toWindow = hit.getScreenCTM();
			const length = hit.getTotalLength();
			for (let along = 0; along <= length && !targets[id]; along += 2) {
				const point = hit.getPointAtLength(along).matrixTransform(toWindow);
				if (inWindow(point) && offLabel(point) && document.elementFromPoint(point.x, point.y)?.closest(".edge-group") === group)
					targets[id] = { x: point.x, y: point.y };
			}
		}
		const canvas = document.getElementById("graphSvg").getBoundingClientRect();
		for (let y = Math.max(canvas.top, 0) + 5; y < Math.min(canvas.bottom, innerHeight); y += 10) {
			for (let x = Math.max(canvas.left, 0) + 5; x < Math.min(canvas.right, innerWidth); x += 10) {
				const found = document.elementFromPoint(x, y);
				if (found?.closest("#graphSvg") && !found.closest(".edge-group, .edge-label-group, .node-group"))
					return { targets, empty: { x, y } };
			}
		}
		return { targets, empty: null };
	})()`);
	assert.ok(empty, "the canvas has a point with no edge, label or card");

	const faults = [];
	let labelMoves = 0;
	const highlightedOrDimmed = `document.querySelectorAll("#graphSvg .edge-group.highlighted, #graphSvg .node-group.dimmed").length`;
	// Moves the pointer onto the edge, then through its label when `throughLabel` is set, to empty canvas, and returns
	// false when the highlight or the dimmed cards stay after the grace time.
	async function hoverAndLeave(id, edge, throughLabel) {
		await mouse("mouseMoved", edge);
		const highlighted = `document.querySelector('#edgesLayer .edge-group[data-id="${id}"]').classList.contains("highlighted")`;
		if (!(await valueAfterSettling(highlighted, true))) faults.push(`${id}: hovering it does not highlight it`);
		if (throughLabel) {
			// The highlighted label takes the pointer, but a canvas control may cover part or all of it.
			const onLabel = await evaluate(`(() => {
				const group = document.querySelector('#edgeLabelsLayer .edge-label-group[data-id="${id}"]');
				const box = group.querySelector(".edge-label-bg").getBoundingClientRect();
				let allUnderControls = true;
				for (let y = Math.ceil(box.top); y <= box.bottom; y++) {
					for (let x = Math.ceil(box.left); x <= box.right; x++) {
						const found = document.elementFromPoint(x, y);
						if (found?.closest(".edge-label-group") === group) return { x, y };
						if (!found?.closest(".canvas-controls")) allUnderControls = false;
					}
				}
				return allUnderControls ? "covered" : null;
			})()`);
			if (onLabel === "covered") {
				// The zoom buttons hide the whole label, so only the move to empty canvas remains.
			} else if (onLabel) {
				await mouse("mouseMoved", onLabel);
				labelMoves++;
			} else faults.push(`${id}: its label is not under the pointer`);
		}
		await mouse("mouseMoved", empty);
		await new Promise((resolve) => setTimeout(resolve, pageData.EDGE_HOVER_GRACE_MS));
		const left = await valueAfterSettling(highlightedOrDimmed, 0);
		if (left === 0) return true;
		const route = throughLabel ? "its label" : "the edge";
		faults.push(`${id}: ${left} highlighted edges and dimmed cards stay after the pointer leaves ${route}`);
		return false;
	}
	try {
		for (const { id } of pageData.EDGES) {
			const target = targets[id];
			if (!target) {
				faults.push(`${id}: the pointer reaches no point of the edge off its label`);
				continue;
			}
			// A dimmed edge ignores the pointer, so after a stuck highlight every later edge would fail only because of it.
			if (!(await hoverAndLeave(id, target, false)) || !(await hoverAndLeave(id, target, true))) break;
		}
	} finally {
		await mouse("mouseMoved", { x: 1, y: 1 });
	}
	if (labelMoves === 0) faults.push("the pointer reached no label");
	assert.deepEqual(faults, []);
});
