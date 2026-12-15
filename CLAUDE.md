# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repository is

The whole project is one self-contained file, `workflow-lean-architecture.html`. It is an interactive explorer of the
`claude-config` architecture: a separate repository with the global `CLAUDE.md`, skills, the `commit-scan` hook,
`install.sh` and the shell aliases. The file has no build step, no package manager and no external dependencies. It
holds inline CSS, inline SVG markup and one inline script in an IIFE (immediately invoked function expression).
The CSS uses `color-mix()`, so the page needs Chrome 111, Safari 16.2 or Firefox 113 or newer. Older browsers drop
the tinted backgrounds.

## Commands

There is no build step. A plain `make` runs `make all`, which runs `make lint` and then `make test`. `make help`
lists the targets, and `make clean` deletes the inline script that `make lint` extracts. The `Makefile` has two check
targets:

- `make test`: the smoke tests in `tests/smoke.test.mjs`, `tests/edge-hover-first-half.test.mjs`,
  `tests/edge-hover-second-half.test.mjs` and `tests/journey-fit.test.mjs`, run with `node --test`. Each
  file runs in its own process, in parallel. Then `tests/serial/timing.test.mjs` runs alone, so that its two timing
  tests share the machine with no other Chromium. They start headless Chromium and
  drive the page through its tabs and buttons over the Chrome DevTools Protocol, with no npm packages. The harness
  that starts Chromium, connects to it and drives the page is in `tests/browser.mjs`, and the edge-hover check that
  the two edge-hover files share is in `tests/edge-hover.mjs`. A test file imports each of them. Their
  names have no `.test.`, so `node --test` does not run them as tests. Chromium needs sockets that the sandbox blocks,
  so run `make test` outside the sandbox. Write probe and screenshot files to `.scratch/probe/`, because a command
  run outside the sandbox sees a different `$TMPDIR`.
- `make lint`: a Node syntax check of the inline script, then the system Prettier (`/usr/bin/prettier`) in check
  mode on the paths in the Makefile's `PRETTIER_PATHS`, with options from `.prettierrc`. When the Prettier check
  fails, run `prettier --write` on the same paths.

The smoke tests catch an edge whose `from` or `to` names a missing node, because routing it throws. They also catch
each data error, which the page writes as one `console.error` at startup. `reportDataErrors()` writes these before
routing: an unknown id in a journey step, an edge from a node to itself, an edge whose id is not `<from>-to-<to>`, two
edges sharing an id, a node whose zone names no zone, two nodes sharing a slot, a zone with no nodes, two zones sharing a slot and a card inside another zone's outline. After
routing, `init()` writes one for each edge with no route, one for each route that breaks a rule, and one when rerouting
stops after `REROUTE_ROUNDS` rounds with a route still changing. The page does not draw an edge with no route.
`placeEdgeLabel()`
writes one for each edge whose label finds no spot on a straight run of its edge. The "page loads without
errors" test fails on each of them. To test a check, call `loadPageWithData(edit)` in the smoke tests. It loads a copy
of the page that runs the statements `edit` on the data before `init()`, and returns the errors.

The `html-lsp` Claude Code plugin, from the `html-lsp` marketplace in the separate `html-lsp` repository, runs
`vscode-html-language-server` on `.html` files. After each edit it reports syntax errors in the inline CSS and
JavaScript. It does not report undefined names, because it checks the script without type checking.

`jsconfig.json` turns on type checking without strict mode, with `noImplicitAny` and `noUnusedLocals`, for every
JavaScript file in the project outside folders that start with a dot: today the files under `tests/`. The
TypeScript language server of the `typescript-lsp` plugin reports type errors, but it may report an older version of a
file. Judge type errors by `tsc -p jsconfig.json`, run with the TypeScript that the language server ships.

- View: open the file in a browser, for example `xdg-open workflow-lean-architecture.html`.

## Architecture

The script is split into 15 numbered sections, each marked by a `/* ===== N. Title ===== */` banner. Find a section by
searching for its banner. All views render from the data in sections 1 and 2:

- `NODE_COLORS`: one `{ dark, light }` pair of colors per node `type` (workflow, utility, gate, artifact, safety,
  config), one color for each theme. It is the only place with the node colors. Right after defining `NODE_COLORS`, the
  script reads the theme setting from `localStorage` and starts in auto when nothing valid is stored. It resolves the
  theme from the setting, where auto follows `prefers-color-scheme`, sets `data-theme` on the root element and writes
  that theme's colors onto it as the CSS variables `--c-*`. It writes them again when the theme switch changes the
  setting or the system setting changes. The CSS reads them with `var()` and `color-mix()`. Do not write them again in
  the CSS.
- `EDGE_CATEGORIES`: the six categories (flow, io, make, gate, safety, install). The filter pills are built
  from this object. Each color is the variable of a `NODE_COLORS` entry, such as `var(--c-workflow)`.
- A literal color appears only in a custom property on `:root` or `:root[data-theme="light"]`. Every other rule,
  inline style and SVG color reads one with `var()`.
- `ZONES`: six zones, each with an `id`, a `title` and a `sub`. A zone has no position of its own: `zoneTerritory()`
  finds the rectangle of its slots from its nodes.
- `NODES`: each node has `id`, `zone`, `type`, `badge`, `title`, `subtitle`, `meta`, `path`, its slot `col` and `row`,
  `summary` and `rules`. At startup, `layOutPage()` routes the edges, chooses the lanes and writes the pixel `x/y/w/h`
  of each node. Each node id is its card name in lower case, without `/`, `.scratch/` or a type prefix, such as `frame`
  and `commitscan`. The person's node id is `user`.
- `EDGES`: each edge has `id` (`<from>-to-<to>`, as in `aliases-to-ro`), `from`, `to`, `cat`, `label` and `detail`.
- `JOURNEYS`: five walkthroughs. Each step lists the node ids and edge ids it highlights.

The pixels come from the routes, not from the data. All cards share one size: at least 360 × 120 px, and as
large as the busiest card side needs. A channel is as wide as its lanes need, and wider where an edge drawn as one
straight run crosses it, so that its label fits on the edge, and the labels of two such edges between the same two
cards fit side by side.

The four tabs share this data:

- Full Graph and Journey Walkthrough draw on the same SVG canvas, `#graphSvg`. Section 7, `updateGraphStyles()`,
  computes highlight and dimming from `state` for the hovered node, the search text, the selected item and the active
  journey step. Change visual state through `state` and then call `updateGraphStyles()`. Do not style elements directly.
- Relation Matrix (section 13) renders `EDGES` into a table.
- workflow.md (section 14), `generateWorkflowMarkdown()`, has a Mermaid `flowchart` and then a relation table. The
  Mermaid node and subgraph declarations are hand-written. The Mermaid edge lines and the table rows are generated by
  looping over `EDGES`.

## Rules for changing the diagram data

- Node layout is manual. Place a node by its slot, `col` and `row`: one card per slot. Edges run only through
  channels and empty slots, so leave a slot empty where a street must pass.
- An edge leaves and enters a card at the center of a side and follows streets: a card's side lines and center lines,
  the middle line of each channel and a zone's title street, which runs along its title row. The Map has a channel on
  all four sides. `routeEdges()` finds each route by its cost in intersections. The comment above `routeEdges()` and
  the cost comment above `INTERSECTION_WEIGHT` give the steps and the costs. An edge between two cards of one zone
  stays inside that zone, and any other edge enters no zone but its two cards' zones. A zone's title and subtitle block
  two vertical streets across its title row: the left and center streets of its first card column. They wrap at word
  breaks so that each line ends before that column's right street, and a title row is as tall as its zone with the
  most lines needs.
- `zoneTerritory()` finds each zone's rectangle from its nodes: the smallest rectangle around their slots, plus a
  title row above it. The zone outline is drawn around that rectangle, so two zones must not share a slot, and no card
  may sit inside another zone's outline. `setCanvasSize()` sets the `viewBox` of `#graphSvg` from the layout, so do
  not edit it.
- Adding, removing or renaming a node or edge touches several places. Update `NODES` or `EDGES`, every `JOURNEYS` step
  that refers to the id. Adding or removing a node also needs its hand-written Mermaid declaration line in
  `generateWorkflowMarkdown()` and its `MERMAID_IDS` entry. The Mermaid lines use their own short ids
  without hyphens, such as `sbx` and `tix`, and a Mermaid id may differ from its `NODES` id. Edges need no Mermaid edit:
  the arrow comes from the edge's category in `MERMAID_ARROWS`.
- The node and edge counts are not written in the HTML or in comments. The runtime fills `statsBadge`, `matrixCount`
  and `journeyStepNum`.
- Node `rules` entries are inserted as raw HTML and may contain `<code>`. Every other text field goes through
  `escapeHtml()`. Keep `rules` entries trusted markup.
- The content describes the real `claude-config` repository: file paths, settings keys, line counts and skill names.
  Keep it consistent with that repository, and ask when a fact cannot be checked from here.
- Report each layout or routing change with a `file://` link to the page before any test numbers, and without
  screenshots.
- When the user points at a route that looks wrong, name the rule the route breaks and add a smoke test that checks
  that rule on every edge. After each change to the costs in `routeEdges()`, list every edge whose card sides or turn
  count changed.
