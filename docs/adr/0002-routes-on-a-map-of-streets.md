# Routes on a map of streets, counted in intersections

Routing by pixel length on a 90 × 60 cell grid needed 1200 px gaps to find routes, which made the cards unreadable at
Fit, and its repair loop stalled. Nodes now sit in map slots, each edge is routed alone on the map's streets by the
fewest intersections, and the page computes card size and channel widths from the routes. This gives up free card
sizes and pixel-length measures for routes that do not depend on pixel sizes, and it replaces the cell grid and lane
routing of 0001.

A route is the cheapest one by a cost counted in intersections: 1 for each intersection it passes, 8 for each turn, 1
for each crossing with a route of an edge that shares a card, and a quarter for each port that other routes already
hold on the side that an end lands on. A crossing with an edge that shares no card costs nothing. Every edge is routed
in order, and then each edge is routed again among all the others until no route changes, so that an edge routed early
does not ignore the routes after it. This gives up the plain rule "fewest intersections, then fewest turns", which gave
long detours in turns and ports on a few cards.

The double card and its side cost were removed on 2026-11-30, when every card became single.
