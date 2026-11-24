# Glossary

The words this project uses for its own concepts, with their exact meanings. Use these words, in these senses,
in conversation, code, comments and commit messages.

## Node

One box in the diagram: a file, profile, skill, artifact or other part of `claude-config`. Each node is an entry
of `NODES` with an `id`, a `zone`, a **Node type** and a fixed position.

- **Avoid:** "component" (the screen uses it as a label: the overview line's "components" and the edge
  inspector heading "Connected Components", which lists the edge's two nodes).

## Node type

The `type` field of a **Node**: workflow, utility, gate, artifact, safety or config. It sets the node's color
(`NODE_COLORS`).

- **Not to be confused with:** **Category**. The words "gate" and "safety" name both a node type and a category.

## Edge

A directed connection from one **Node** to another: an entry of `EDGES` with an `id` (`e01`…), `from`, `to`, a
**Category**, a `label` and a `detail`.

- **Avoid:** "relation" (the screen shows it as a label, for example the stats badge's "relations" and "Outgoing Relations").

## Category

The kind of an **Edge**: flow, io, make, gate, safety or install. Each is a key of `EDGE_CATEGORIES`, and
the edge's `cat` field holds it. The filter pills show and hide edges by category.

- **Avoid:** "layer" for this meaning (the screen labels categories "Layers", "Relation Layers" and "Layer").

## Leader line

The dashed line from an **Edge**'s label to the point of its curve the label belongs to. `placeEdgeLabel()` draws one
when it moves the label off the curve and the line crosses no card. When every such line would cross a card, it places
the label off the curve without one.

## Layer

A level of the `claude-config` configuration that this diagram describes: the global layer (the installed
`~/.claude/` files and the `.scratch/` line in git's global ignore file) or the project layer (a repository's own
`Makefile`, `CLAUDE.md`, `GLOSSARY.md`, `docs/adr/`, `.claude/rules/` and `.claude/settings.json`).

- **Not to be confused with:** **Category**; the SVG groups `zonesLayer`, `edgesLayer`, `nodesLayer` and
  `edgeLabelsLayer`, which are drawing order only (the labels layer is last so labels paint over the node cards).

## Zone

One of the six labelled background rectangles in `ZONES`, which group nodes by role. Each **Node** belongs to
exactly one zone and is placed inside its rectangle.

## Journey

One of the five guided walkthroughs in `JOURNEYS`, shown in the "Journey Walkthrough" tab. A journey is an
ordered list of **Step**s.

## Step

One stage of a **Journey**: a `tag`, `title`, `desc`, `guardrail`, and the node ids and edge ids it highlights.
