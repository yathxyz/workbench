# Canvas viewers: measure the board before replacing its renderer

## Baseline

Production baseline: `8756f7c`, Linux x86-64, Intel Core i5-13500, Nix-pinned headless Chromium 153.0.8010.12, 1500 × 950, service workers blocked.
The [existing performance walk](../../tests/perf.mts) passed with `--cards 133 --pages 33` (cards added to the seed, not totals); its 20 Edwin keystrokes had p95 1.5 ms to the frame DOM and 16.8 ms to the next rAF, with 24 live frames.
It also recorded a 33.4 ms worst rAF gap during one real 200k-line PTY burst and a 950 ms gap in its combined many-card pan/zoom scenario; that scenario mixes camera moves and does not isolate LOD or viewport density.

The same harness now has a `--canvas-size` mode with exact persisted card counts and fresh services/browser per run.
Boards use a ten-column grid (400 × 300 world-unit cards, 440 × 340 pitch): 20% short Edwin pages, 40% idle simulated xterms, 40% empty sketches, no edges or ink.
Real hub, web, Caddy and Edwin; no bulk live PTYs, ACP replay, active typing, embedded sites, PDFs or large images.
At z=0.65 and about z=0.30 it pans horizontally 768 screen px and back using wheel input; Ctrl-wheel zooms between them, including both settled LOD changes and fades.
The benchmark checks that the camera moves the expected distance, both LOD changes occur, Edwin renders seeded text and the page reports no errors.
It explicitly schedules the initial Edwin sweep after the `/edit` handshake, before timing.

```sh
before=$(nix build --no-link --print-out-paths "git+file://$PWD?rev=8756f7c1c4dafcc3d05b6c0e1adde80a8c0754ab#workbench-web")
export WB_BENCH_ROOT="$before"
bash tests/run-front-bench.sh perf.mts --cards 133 --pages 33 --json /tmp/original.json
for rep in 1 2; do
  for n in 50 200 1000; do
    bash tests/run-front-bench.sh perf.mts --canvas-size "$n" --json "/tmp/canvas-$n-$rep.json"
  done
done
bash tests/run-front-bench.sh perf.mts --canvas-size 1000 --json /tmp/canvas-profile.json --profiles /tmp/canvas-cpu
```

Milliseconds below are ranges across two unprofiled runs per size, not error bars or CI limits; [raw baseline data](canvas-viewers-baseline.jsonl).
Frame time is the interval between Chromium `requestAnimationFrame` timestamps; it measures missed refresh opportunities, not physical presentation or input latency.
LOD is the interval bracketing the `.far` class change, not an isolated measurement of the class toggle; subsequent fade work is also in the zoom phase.
CDP style, layout and renderer task time are thread-time sums over the full phase, not per-frame timings.

| Total cards | Motion | rAF p50 | rAF p95 | Worst gap | LOD gap |
|---:|---|---:|---:|---:|---:|
| 50 | Pan near | 16.7 | 16.8–33.2 | 16.8–33.4 | — |
| 50 | Zoom out | 16.7 | 16.8–50.0 | 16.8–50.1 | 16.7–50.0 |
| 50 | Pan far | 16.7 | 16.7–16.8 | 16.8 | — |
| 50 | Zoom in | 16.7 | 16.8–50.0 | 16.8–50.0 | 16.6–33.5 |
| 200 | Pan near | 16.7 | 16.7–33.4 | 50.1–66.7 | — |
| 200 | Zoom out | 33.3–50.0 | 183.3–283.3 | 183.3–283.3 | 183.3–266.6 |
| 200 | Pan far | 16.7 | 33.3 | 50.1 | — |
| 200 | Zoom in | 33.4–66.7 | 166.7–316.6 | 283.4–316.6 | 149.9–183.3 |
| 1,000 | Pan near | 16.7 | 16.7–33.4 | 16.8–50.0 | — |
| 1,000 | Zoom out | 33.3–116.7 | 350.0–1,549.9 | 716.6–2,483.2 | 716.6–2,483.2 |
| 1,000 | Pan far | 16.7 | 16.8–50.0 | 50.0–166.8 | — |
| 1,000 | Zoom in | 150.0–183.3 | 483.3–1,550.0 | 483.3–1,550.0 | 483.3–1,349.9 |

End-of-pan snapshots, back at the original horizontal position:

| Cards | Zoom | Cards in viewport | Live Edwin frames (incl. margin) | Connected elements under `#world` | Renderer DOM nodes | V8 heap used, MiB |
|---:|---|---:|---:|---:|---:|---:|
| 50 | Near | 24 | 10 | 2,406 | 7,911–7,917 | 15.0–16.6 |
| 50 | Far | 50 | 0 | 1,966 | 5,836 | 11.9 |
| 200 | Near | 30 | 20 | 8,726 | 17,233–17,298 | 24.6–25.0 |
| 200 | Far | 80 | 0 | 7,846 | 18,830–18,890 | 17.7–21.0 |
| 1,000 | Near | 30 | 20 | 40,086 | 65,617–68,147 | 56.9–68.1 |
| 1,000 | Far | 80 | 0 | 39,206 | 72,066–72,553 | 53.1–61.2 |

The CDP DOM counter includes text and can retain detached nodes until GC, unlike the connected element count.
V8 heap is a point sample without forced GC, not peak memory, renderer RSS, GPU memory or server memory.
Near/far heap samples are not a causal estimate of savings from LOD.
The runs are noisy, headless and roughly 60 Hz; they are not evidence for 120 Hz, mobile, an all-visible 1,000-card board, or Scope-scale source rendering.

## Where time goes

| Cards | Motion | Renderer task ms | Style recalculation ms | Layout ms |
|---:|---|---:|---:|---:|
| 50 | Zoom out | 197–448 | 124–289 | 10–25 |
| 50 | Zoom in | 163–385 | 98–221 | 12–39 |
| 200 | Zoom out | 844–1,165 | 527–774 | 59–84 |
| 200 | Zoom in | 1,069–1,228 | 638–745 | 140–146 |
| 1,000 | Zoom out | 3,421–12,232 | 2,936–10,549 | 110–490 |
| 1,000 | Zoom in | 3,316–10,049 | 2,754–8,503 | 227–706 |

- `applyCam` in [app.ts](../../web/app.ts#L57) already transforms the board with one CSS transform, not per-card position updates on pan. It also updates the viewport grid and zoom readout, walks card chrome on zoom changes and schedules `frUpdate`. At baseline the inherited `--iz` value changes on `#world` on every zoom step, although on a fine pointer only folder tabs use it. At 1,000 cards style is about 83–86% of the zoom thread time, versus just 26–54 ms of style in the entire near-pan phase. Do not blame the graph or start by moving paint to a GPU.
- [F-A36](../amendments/F-A36.md) already specifies two LOD levels, hysteresis at 0.42/0.48, a swap on settle and a 120 ms fade. The swap changes `#world` classes, forces a layout read, then toggles the fade class; on return it fits visible cards first. Far mode rewrites all snapshot text on entry and every 1.5 s, even if unchanged. `.far` hides ordinary card bodies with `visibility`, not by unmounting them; [images deliberately remain visible](../amendments/F-A32.md). The LOD gap alone does not separate style, synchronous geometry reads, snapshots, fitting and browser paint.
- [Edwin](../amendments/F-A27.md) already culls live page frames by viewport plus one viewport of margin, prioritizes focused frames under the 24-frame cap and closes inactive off-screen replicas after five minutes (subject to pending edits and other holders). This is not generic card culling: `.node`, page snapshot and other card trees remain. [PDF bitmaps](../amendments/F-A40.md) also have a separate viewport/budget policy (6/card, 18/tab, with a pdf.js worker configured); their card shells are not culled.
- `mountTerm` retains an xterm with the default DOM renderer, 5,000 lines of configured scrollback and a resize observer for each terminal card. The bulk run uses idle buffers; the legacy flood profile shows parsing, scroll/buffer copying and WebSocket handling as well as browser work, so a WebGL addon would not remove all of that cost. SVG edges use cached rough.js geometry and get transformed along with the board; the grid workload has no edges, so it does not price a renderer replacement for them.
- The separate Graph view is Canvas2D; `graphTick` does pairwise repulsion on the main thread and `graphStart` runs 220 initial ticks synchronously on first open. At 1,000 **graph** nodes that is 499,500 pairs per tick, about 110 million pairs before the first draw. The default graph does not show all card kinds, and the canvas matrix does not measure that cost. Profile Graph build, layout and drawing separately before replacing any one of them.

## Scoped change

`applyCam` now writes `--iz` on `#frames` for folder labels and resize handles, and on `#nodes` only while the primary pointer is coarse.
Pointer changes update the latter value at the current zoom, without moving the camera.
This removes an inherited-value change from the large card subtree on fine pointers without changing the camera transform, LOD, card mounting or reconnect rules.
No new design amendment: [F-A36](../amendments/F-A36.md) is unchanged; its existing N68 check now checks 44 **screen** pixels at z=0.8 instead of measuring unscaled pseudo-elements.
A Chromium check on the packaged page measured a 30 px folder tab at z=1 and z=0.8 and 44 px resize/header targets after switching from a fine to a coarse primary pointer at z=0.8.

### Before → after

Two unprofiled runs per size per version, same input and viewport, baseline first rather than interleaved.
The candidate used the same pinned runtime versions; after Nix GC, the harness registered an already cached fake-agent binary, which the fixture never launches.
[Raw candidate data](canvas-viewers-after.jsonl).
To reproduce the candidate, repeat the baseline loop with `WB_BENCH_ROOT="$(nix build --no-link --print-out-paths .#workbench-web)"` exported instead.

| Cards | Motion | rAF p95 before → after, ms | After p50 / worst gap, ms | After LOD gap, ms |
|---:|---|---:|---:|---:|
| 50 | Pan near | 16.8–33.2 → 16.8 | 16.7 / 16.8 | — |
| 50 | Zoom out | 16.8–50.0 → 16.7 | 16.7 / 16.7–16.8 | 16.7 |
| 50 | Pan far | 16.7–16.8 → 16.7–16.8 | 16.7 / 16.8 | — |
| 50 | Zoom in | 16.8–50.0 → 16.7–16.8 | 16.7 / 16.8 | 16.6 |
| 200 | Pan near | 16.7–33.4 → 16.7 | 16.7 / 16.8–33.3 | — |
| 200 | Zoom out | 183.3–283.3 → 33.3 | 16.7 / 66.7–83.3 | 66.7–83.3 |
| 200 | Pan far | 33.3 → 16.7–16.8 | 16.7 / 16.8 | — |
| 200 | Zoom in | 166.7–316.6 → 50.0 | 16.7 / 50.1–66.7 | 50.0–50.1 |
| 1,000 | Pan near | 16.7–33.4 → 16.7–16.8 | 16.7 / 33.3–33.4 | — |
| 1,000 | Zoom out | 350.0–1,549.9 → 266.6–300.0 | 16.8–33.3 / 666.6–783.3 | 666.6–783.3 |
| 1,000 | Pan far | 16.8–50.0 → 16.8 | 16.7 / 66.6–83.4 | — |
| 1,000 | Zoom in | 483.3–1,550.0 → 166.7–216.6 | 16.7 / 383.3–416.7 | 383.3–416.7 |

| Cards | Zoom-out style, ms before → after | Zoom-in style, ms before → after | After renderer DOM nodes, near / far | After V8 heap, near / far, MiB |
|---:|---:|---:|---:|---:|
| 50 | 124–289 → 19–23 | 98–221 → 14–15 | 7,923–7,927 / 5,004–5,834 | 15.1 / 11.7–11.8 |
| 200 | 527–774 → 66–69 | 638–745 → 47–48 | 17,155–17,197 / 18,685–18,722 | 23.5–23.6 / 17.6–20.3 |
| 1,000 | 2,936–10,549 → 855–1,010 | 2,754–8,503 → 423–490 | 66,033–66,807 / 70,102–70,767 | 58.5–59.0 / 52.5–55.2 |

The non-overlapping zoom style ranges identify a worthwhile desktop change; steady pan ranges do not establish a separate pan win.
Connected element counts and Edwin frame counts are identical before and after at each pose, as expected; the data do not establish a memory saving.
At 1,000 cards the far-entry gap is still 667–783 ms, overlapping the better baseline run, so the change does not fix the LOD hitch or reach a 60 Hz zoom budget.
It is not expected to save inherited-style work in the coarse-pointer card subtree, where that value is still used.

## What to do with the briefing

The Scope demo is a useful interaction reference, not a benchmark target: the 51M lines, 120 Hz and ~3 GB are attributed to its author, not measured here.
A tiled source index with a fixed layout and deliberately limited visible labels is a different workload from live, selectable terminal/editor DOM.

| Idea | Fit and expected gain | Cost and what could break |
|---|---|---|
| DOM culling + spatial index | Worth a bounded prototype if residual tails, load or heap matter on target devices. At 1,000 cards only 30 near / 80 far intersect this viewport; a query could exclude 97% / 92% of card rectangles before margins, not 97% of time or memory. The 40k connected elements at 1,000 versus 8.7k at 200 with the same near viewport show why projection is worth investigating. Try measured rectangle scans and selective work first; index only if query/update cost warrants it. | Medium for skipping work, high for detaching or disposing live interiors. Index updates must follow drag, resize, folder/desk layout, deck visibility and remote board changes; geometry must account for ink and handles outside card bounds. `content-visibility` can skip rendering but does not remove nodes or xterm buffers; containment can clip ink and touch targets. Detaching can lose focus, selection and iframe state; disposing can lose xterm scrollback, interrupt PTY resize/replay or hide ACP attention. Keep session lifetimes separate; pin focused, edited and dragged cards and preserve keyboard jumps ([F-A21](../amendments/F-A21.md)). |
| Level of detail | Worth tuning existing LOD before adding tiers. Target the measured crossing gaps and the periodic full-board snapshot pass; update visible/margin snapshots and avoid unchanged DOM writes only if measurements after the CSS fix justify it. A true wide overview may eventually need title/status or aggregation, but this test stops at 0.30. | Low for pruning redundant work, medium for changing the projection. Preserve settle, hysteresis, fade, first near fit and image exceptions. Stale terminal or page previews, missed busy/attention indicators and disappearing ink are regressions; a skipped off-screen snapshot needs to be ready when panned into view. |
| GPU world layer | Defer. Steady near pan already has a 16.7 ms median at all sizes, and the zoom baseline is dominated by DOM style. Drawing on a GPU *while keeping the same DOM updates* will not fix that. Revisit only if a dense overview or edge-heavy trace still misses budget after reducing DOM work. Use a single read-mostly layer with live DOM near, not a renderer rewrite. Separately gate any xterm WebGL test on heavy-output traces, not empty-shell zoom. | High: batch geometry, glyph atlas/Unicode and theme handling, hit testing, z-order, picking, accessible and keyboard equivalents, device-pixel alignment and context loss/fallback. DOM/GPU drift can move click targets; edge labels are interactive, and folders, snapshots and ink have existing affordances. One context per visible terminal is not a sustainable default. Neither a Canvas2D Graph swap nor WebGL drawing alone fixes Graph's quadratic layout; if Graph misses its own budget, change or schedule the layout before changing draw backends. |
| Code map | Product work, no measured canvas speedup. If file discovery or activity attribution is the goal, try a read-only 2D directory/file map with Git-tracked metadata and bounded chunks; open selected paths using the existing Edwin file-open flow. Add syntax indexing or tiles only against an explicit repository-size and time-to-first-map target. Workbench already has a filesystem perspective, but not this treemap. | High: repository/worktree identity across hosts, symlinks and path policy, ignores/binaries, incremental refresh, bounded memory and auth. Hub journals retain ACP updates verbatim and the UI can read `locations`; that is not authoritative coverage of reads/writes by every adapter, shell or subagent. Attribute only reported activity with known host/worktree and distinguish unknown, reported read and confirmed edit. Do not broaden Edwin access or make source pixels editable in two places. |
| 3D | Defer until a 2D map has a validated task that benefits from depth. No speedup supported here; 3D adds rendering and input work. If useful, tilt the map only, and keep editors and session controls flat. | High: projection, ray picking, label occlusion, performance on touch devices, keyboard/reduced-motion fallback. `zoomPath` interpolates a 2D center and width, not a perspective camera. Tilting the whole board risks breaking text selection, caret placement, pen input and readable attention cues. |

## Recommended order

1. Keep the browser and the existing live-card lifecycle. Scope the inherited inverse zoom to the CSS consumers, and protect the existing [N68](../ui-checks/N68.md) touch contract at a fractional zoom.
2. Re-run the matrix with a representative phone and a board containing active PTY/ACP cards, dense edges and a zoom-to-fit overview; look at steady motion, LOD transition and output/attention separately. If the transition is still material, profile the forced style flush, immediate fit and snapshot writes before touching the thresholds or fade.
3. If DOM size, heap or pan tails remain a problem, test selective off-screen work, then a viewport-plus-margin projection for one cheap kind. Keep lifecycle and focus checks ahead of a spatial index, generic DOM removal or xterm renderer work.
4. Prototype a flat overview draw layer only if that path still misses the board budget. Benchmark the Graph separately and change its layout only if its own numbers justify it.
5. If approved as a product goal, prototype a read-only 2D code map with Edwin handoff and evidence-labeled agent overlays. Consider 3D or a desktop wrapper only against a named task the web UI cannot meet.

## Owner decisions (briefing §7; not acted on)

| Decision | Recommendation |
|---|---|
| PixiJS or hand-written WebGL2? | Neither now. If measured need survives, compare a small Canvas2D baseline with one supported GPU layer; prefer a maintained renderer over owning text shaping, atlases, picking and fallbacks if the bundle and compatibility costs are accepted. |
| Code map/3D in Workbench, in Edwin, or separate? | Workbench can own the read-only map and its session overlay if the owner wants it; Edwin stays the source editor. Keep a general-purpose large code explorer separate unless the Workbench-specific workflow proves valuable. No 3D commitment. |
| Buy a tldraw license? | No. Do not adopt or purchase it; replacing the current interaction stack is poor fit independently of production license terms. |
| Tauri/native? | No default native build. Keep the server-hosted, proxy-authenticated PWA ([design §§2, 8](../DESIGN.md)); consider a wrapper only for a concrete OS integration need, without bypassing that boundary. |
| Thousands of cards or millions of lines? | Prioritize a useful, responsive 1,000-card board, including modest client hardware. Pick a 60 Hz target on named devices; treat 120 Hz and millions of lines as separate goals, each with its own workload and budgets. |
