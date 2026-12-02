# Glossary

The words this project uses for its own concepts, with their exact meanings. Use these words, in these senses,
in conversation, code, comments and commit messages.

## Node

One box in the diagram: a file, profile, skill, artifact or other part of `claude-config`. Each node is an entry
of `NODES` with an `id`, a `zone` and a **Node type**, and fills a **Slot** of the **Map**.

- **Avoid:** "component" (the screen uses it as a label: the overview line's "components" and the edge
  inspector heading "Connected Components", which lists the edge's two nodes), and "element", the C4 model's word
  for a node.

## Node type

The `type` field of a **Node**: workflow, utility, gate, artifact, safety or config. It sets the node's color
(`NODE_COLORS`).

- **Not to be confused with:** **Category**. The words "gate" and "safety" name both a node type and a category.

## Edge

A directed connection from one **Node** to another: an entry of `EDGES` with an `id` (`<from>-to-<to>`, as in
`aliases-to-ro`), `from`, `to`, a **Category**, a `label` and a `detail`. At most one edge runs from one node to
another.

- **Avoid:** "relation" (the screen shows it as a label, for example the stats badge's "relations" and "Outgoing
  Relations"), and "relationship", the C4 model's word for an edge.

## Category

The kind of an **Edge**: flow, io, make, gate, safety or install. Each is a key of `EDGE_CATEGORIES`, and
the edge's `cat` field holds it. The filter pills show and hide edges by category.

- **Avoid:** "layer" for this meaning (the screen labels categories "Layers", "Relation Layers" and "Layer").

## Label triangle

A small flat triangle on a label's side, in its edge's color, with its tip on the label's own edge where the edge passes
through the label. A label has two, pointing apart.

- **Not to be confused with:** the arrowhead, the marker at an edge's end that shows its direction.

## Key

The overview inspector's title and its "Relation Layers" list, which explains each **Category**'s line.

- **Avoid:** "legend" (the overview inspector's category list uses it as a CSS class, `legend-row`).

## Theme

The set of page colors in effect: light or dark. The **Theme setting** decides which one is in effect.

- **Avoid:** "mode" and "skin".

## Theme setting

The reader's choice on the theme switch: auto, light or dark. Auto follows the system's light or dark setting, which
CSS reads as `prefers-color-scheme`.

- **Not to be confused with:** **Theme**, the colors in effect. The setting auto shows a light or a dark theme.

## Layer

A level of the `claude-config` configuration that this diagram describes: the global layer (the installed
`~/.claude/` files and the `.scratch/` line in git's global ignore file) or the project layer (a repository's own
`Makefile`, `CLAUDE.md`, `GLOSSARY.md`, `docs/adr/`, `.claude/rules/` and `.claude/settings.json`).

- **Not to be confused with:** **Category**; the SVG groups `zonesLayer`, `edgesLayer`, `nodesLayer` and
  `edgeLabelsLayer`, which are drawing order only (the labels layer is last so labels paint over the node cards).

## Zone

One of the six labelled groups in `ZONES`, which group nodes by role. Its outline is the smallest rectangle around the
**Slot**s of its nodes, keeping the same room from its outer cards that neighbouring cards in the zone keep from the
**Street** between them, with a title row above them. The title row holds the zone's title street, which runs across
the zone's width. Edges may run through the title row, but not over the zone's title and subtitle text. Each **Node**
belongs to exactly one zone.

## Map

The arrangement of the cards in **Slot**s, by map column and map row. Node positions in the data are map positions.

- **Avoid:** "grid" (the old cell grid used it).

## Slot

One map column in one map row of the **Map**. A card fills one slot.

## Channel

The space between two neighbouring map columns or map rows, or outside the first or last one, across the whole canvas.
Its width comes from its **Lane**s.

- **Avoid:** "gap" (the code uses it for clearance distances) and "gutter".

## Street

A line of the **Map** that routes follow: a card's side line or center line, the middle line of a **Channel**, or a
zone's title street along its title row. It runs only through channels and stops at cards.

- **Avoid:** "road".

## Intersection

A point where two **Street**s cross. A **Route**'s length is the number of intersections it passes.

- **Avoid:** "node" and "vertex" ("node" names a **Node**).

## Route

The **Street**s an **Edge** follows and the **Intersection**s where it turns, found for the edge alone before lanes and
ports. The drawn path follows its route in **Lane**s.

## Lane

The track of one **Edge** beside a **Street**, inside its **Channel**. Two edges share a lane only where their stretches
do not overlap.

## Port

The point where an **Edge** leaves or enters a card side. Each edge has its own port, and the ports on a side spread
around the side's center line.

## Journey

One of the five guided walkthroughs in `JOURNEYS`, shown in the "Journey Walkthrough" tab. A journey is an
ordered list of **Step**s.

## Step

One stage of a **Journey**: a `tag`, `title`, `desc`, `guardrail`, and the node ids and edge ids it highlights.

## Journey dock

The panel at the top left of the canvas in the "Journey Walkthrough" tab, with the **Step**'s title and text and the Prev,
Next and Focus buttons. It covers part of the canvas.

- **Avoid:** "panel", and "card", which names a **Node**'s box (the CSS class is `journey-dock`).
