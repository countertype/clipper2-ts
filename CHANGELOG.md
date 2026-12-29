# Changelog

All changes to this project will be documented in this file

## [Unreleased]

### Changed

- `Core`: a crossing that rounds to a point a unit beside an end of one of its two segments takes that end, when the end lies within half a unit of the other segment's line and both segments are at least 8 units long. Near coincident edges are no longer left with a vertex a unit away from a shared end (PolyClipping/Clipper2 [733d8da4](https://github.com/PolyClipping/Clipper2/commit/733d8da4))

### Fixed

- `Engine`: `union` and `intersect` of a self-touching path keep a spike or lobe that was cut off where an edge rounded onto a new local minimum, as the path `1,1 1,8 4,5 6,8 9,1 8,3 7,5`, which came back with area 21 in place of 22. A tied bound is ordered by the bottom of the edge already there when that edge's top lies on the bound's line, and a minimum is placed past tied edges that stay clear of both its bounds in place of crossing them (PolyClipping/Clipper2 [15b09707](https://github.com/PolyClipping/Clipper2/commit/15b09707), [cf4a1602](https://github.com/PolyClipping/Clipper2/commit/cf4a1602), [#28](https://github.com/PolyClipping/Clipper2/issues/28))
- `ramerDouglasPeucker`, `ramerDouglasPeuckerD`: a path whose last point repeats its first keeps the corner before that point, where a square given with its closing point came back as a triangle. This is fixed here ahead of upstream (PolyClipping/Clipper2 [#32](https://github.com/PolyClipping/Clipper2/issues/32))

## [3.0.1]

The major version follows upstream Clipper2. Minor and patch versions are this package's own. Current as of PolyClipping/Clipper2 [7f9b3ac6](https://github.com/PolyClipping/Clipper2/commit/7f9b3ac6)

### Added

- `Offset`: `ClipperOffset.clampToRange`, off by default, clamps where an offset would throw a `RangeError`. A delta beyond `Number.MAX_SAFE_INTEGER` keeps its sign at that magnitude, output coordinates beyond it saturate to it, and arcs are capped at 2^20 steps per full circle. A NaN delta still throws (PolyClipping/Clipper2 [82ab4d45](https://github.com/PolyClipping/Clipper2/commit/82ab4d45))
- `Offset`: `ClipperOffset.nonNegativeInput`, off by default, is for input that winds nowhere negatively, as any boolean result. A growing offset with round joins then emits a concave join as the one point where its offset edges cross, where the edges are long enough, in place of a loop of three points. Boundaries can move by about a unit (PolyClipping/Clipper2 [0d2e5ac2](https://github.com/PolyClipping/Clipper2/commit/0d2e5ac2))

### Changed

- `Offset`: an offset that cannot be computed throws a `RangeError` where it returned a wrong or empty result. This covers a delta, from `execute` or the delta callback, that is not finite or passes `Number.MAX_SAFE_INTEGER`, an input coordinate past that limit, and an offset whose points pass it, as a large delta or miter limit can make them. Upstream reports these through an error code (PolyClipping/Clipper2 [c8b37bbf](https://github.com/PolyClipping/Clipper2/commit/c8b37bbf), [fadce86d](https://github.com/PolyClipping/Clipper2/commit/fadce86d), [ab864280](https://github.com/PolyClipping/Clipper2/commit/ab864280))
- `Offset`: an arc that needs more than 2^22 steps, as a very fine arc tolerance on a very large delta can ask for, throws a `RangeError`. Upstream's limit is 2^31 - 1, which memory here does not reach. It takes an arc tolerance under about 3e-13 of the delta to pass 2^22: a buffer of 1 degree on coordinates in degrees at 9 decimal places, with an arc tolerance of a hundredth of a unit, takes 700,000 steps a circle (PolyClipping/Clipper2 [f013e6fc](https://github.com/PolyClipping/Clipper2/commit/f013e6fc))
- `ellipse`, `ellipseD`: a radius that is not finite gives an empty path. So does an `ellipse` or `ellipseD` whose default step count would pass 2^22, where upstream's limit is 2^31 - 1, which memory here does not reach, and an `ellipse` whose centre is not finite or whose points would pass `Number.MAX_SAFE_INTEGER` (PolyClipping/Clipper2 [e9c83394](https://github.com/PolyClipping/Clipper2/commit/e9c83394))

### Performance

- `Engine`: deeply nested rings and rings that split many times along horizontal edges clip 4 to 10 times faster at a few thousand rings. A new ring's owner is set without climbing the owner chain, the pairing of horizontal segments stops at the first segment past the current one's right end, and a `PolyTree` split rejects points outside the remaining ring's bounds (PolyClipping/Clipper2 [7f9b3ac6](https://github.com/PolyClipping/Clipper2/commit/7f9b3ac6))
- `Engine`: clipping is 13 to 28% faster on the benchmark workloads. At the top of each scanbeam only the edges that are out of order are sorted, and a scanbeam with no crossings visits only the edges that end there (PolyClipping/Clipper2 [7d48c2ba](https://github.com/PolyClipping/Clipper2/commit/7d48c2ba), [dff48b5c](https://github.com/PolyClipping/Clipper2/commit/dff48b5c))
- `Engine`: input with many local minima at the same y, as shapes on a grid, clips up to 1.75 times faster at 160,000 shapes. A left bound is inserted from the one before it where it scanned from the first edge (PolyClipping/Clipper2 [e08d4b6b](https://github.com/PolyClipping/Clipper2/commit/e08d4b6b))
- `Engine`: `PolyTree` nesting skips the edges wholly left of a point when testing it against a ring (PolyClipping/Clipper2 [3f0acae9](https://github.com/PolyClipping/Clipper2/commit/3f0acae9))

### Fixed

- `Core`: `crossProductSign` and `isCollinear` are exact when two coordinates lie more than `Number.MAX_SAFE_INTEGER` apart, where the rounded difference could give the wrong answer
- `Engine`: two edges are joined at a vertex only if they are collinear there, so `xor` of a thin triangle with itself is empty and `intersect` returns it (PolyClipping/Clipper2 [c9ed35b8](https://github.com/PolyClipping/Clipper2/commit/c9ed35b8), [#22](https://github.com/PolyClipping/Clipper2/issues/22))
- `Engine`: joining two output rings across a filled region keeps the corner where they meet (PolyClipping/Clipper2 [fcf1d60d](https://github.com/PolyClipping/Clipper2/commit/fcf1d60d))
- `Engine`: a `PolyTree` keeps a ring inside its owner when a split off that owner was discarded (PolyClipping/Clipper2 [6c75d9d8](https://github.com/PolyClipping/Clipper2/commit/6c75d9d8))
- `Engine`: a triangle of the input with two corners within a unit of each other is returned, where `union` and `intersect` dropped it as a leftover of rounding. Such a triangle is still dropped when one of its points is a rounded crossing, unless one of the two entries below keeps it. This is fixed here ahead of upstream (PolyClipping/Clipper2 [#27](https://github.com/PolyClipping/Clipper2/issues/27))
- `Engine`: a thin lobe is returned where a crossing rounded to within a unit of one of its corners, as a lobe 140 long and 1.4 wide whose area of about 100 was lost. A triangle with two corners that close and no side on an input edge is kept when it has room for a point 0.7 from each side and the input is filled at its centroid as the triangle claims (PolyClipping/Clipper2 [3f7132e2](https://github.com/PolyClipping/Clipper2/commit/3f7132e2))
- `Engine`: what is left of a self-crossing ring after it is split is cleaned of collinear points again. The split's crossing is rounded and could land on the ring's own line, which left a spike in a returned path, or a path of three points on one line that a paths result held and a `PolyTree` did not. This is fixed here ahead of upstream
- `Engine`: a `ReuseableDataContainer64` attached more than once to one clipper gives the same result as its paths added that many times, where the clip could run until memory ran out. A repeated attach copies the container's vertices; the first still shares them. This is fixed here ahead of upstream (PolyClipping/Clipper2 [#25](https://github.com/PolyClipping/Clipper2/issues/25))
- `Engine`, `Clipper`: deeply nested input no longer overflows the call stack. Building a `PolyTree` from thousands of rings nested inside each other or from a long row of bridged holes, `PolyTree` `area` and `toString`, `polyTreeToPaths64`, `polyTreeToPathsD` and `ramerDouglasPeucker` now loop where they recursed (PolyClipping/Clipper2 [94eaf22b](https://github.com/PolyClipping/Clipper2/commit/94eaf22b), [#23](https://github.com/PolyClipping/Clipper2/issues/23))
- `ramerDouglasPeucker`, `ramerDouglasPeuckerD`: a `NaN` tolerance no longer hangs on a path with a collinear point (PolyClipping/Clipper2 [94eaf22b](https://github.com/PolyClipping/Clipper2/commit/94eaf22b))
- `Offset`: a closed path's nearly reversed concave corner gets the concave join, so a needle shrunk past its width leaves nothing and a needle-shaped hole closes (PolyClipping/Clipper2 [6e30b242](https://github.com/PolyClipping/Clipper2/commit/6e30b242))

## [3.0.0]

### Removed

- `Triangulation`: `triangulate`, `triangulateD`, `Delaunay` and `TriangulateResult` are removed, as announced in 2.0.1-20, since Clipper2 has withdrawn its triangulation module ([#41](https://github.com/countertype/clipper2-ts/issues/41))

### Fixed

- `Engine`: the Z callback is called for points made by a split or a join at a crossing, which kept `z = 0` (PolyClipping/Clipper2 [e4b7b4c4](https://github.com/PolyClipping/Clipper2/commit/e4b7b4c4), [#16](https://github.com/PolyClipping/Clipper2/issues/16))
- `Engine`: a `PolyTree` no longer returns a polygon as a hole of another that it overlaps by less than a unit along an edge; such a ring is nested where the sweep closed it (PolyClipping/Clipper2 [a0871caa](https://github.com/PolyClipping/Clipper2/commit/a0871caa), [#15](https://github.com/PolyClipping/Clipper2/issues/15))
- `Offset`: shrinking a polygon no longer leaves one-unit edges beside nearly flat concave corners, which now use the crossing of the two offset edges (PolyClipping/Clipper2 [8b2458bf](https://github.com/PolyClipping/Clipper2/commit/8b2458bf), [#20](https://github.com/PolyClipping/Clipper2/issues/20))

## [2.0.1-20]

### Deprecated

- `Triangulation`: `triangulate`, `triangulateD`, `Delaunay` and `TriangulateResult` are deprecated and will be removed in the next release, since Clipper2 has withdrawn its triangulation module ([#41](https://github.com/countertype/clipper2-ts/issues/41)). A deprecation warning is logged on first use, through `console.warn` under `--throw-deprecation` so that it cannot end the process

### Added

- `Triangulation`: opt-in `preserveCollinear` for `triangulate`, `triangulateD` and `Delaunay`, which keeps every boundary segment or fails ([#43](https://github.com/countertype/clipper2-ts/pull/43))

- `Clipper`: `rectClipD` and `rectClipLinesD`, which always clip decimal paths at a precision; `unionD(subject, fillRule, precision)`; a `decimalPlaces` argument for `minkowskiSumD` and `minkowskiDiffD`

### Fixed

- `Triangulation`: removed the fan-angle cutoff from 2.0.1-14, which could report success with regions left untriangulated; triangulation is 1.5-2x slower and now covers the input exactly ([#42](https://github.com/countertype/clipper2-ts/pull/42))
- `Triangulation`: zero-area sweep triangles no longer leave T-junctions along aligned hole boundaries ([#42](https://github.com/countertype/clipper2-ts/pull/42))
- `Triangulation`: `addPath` tracks the vertex before each local minimum, fixing `fail` results and overlapping triangles on spiky polygons
- `Triangulation`: `segsIntersect` always uses the exact orientation test
- `Triangulation`: a bridge that would run through another vertex ends at that vertex (PolyClipping/Clipper2 [#12](https://github.com/PolyClipping/Clipper2/issues/12))
- `Triangulation`: wrongly oriented paths are added again reversed instead of being fixed up in place
- `Offset`: square joins compute the corner with `getLineIntersectPtD`, clamped to the cap segment, as in C++ ([#44](https://github.com/countertype/clipper2-ts/issues/44))
- `Core`: `getLineIntersectPt` rounds intersection points instead of truncating them (PolyClipping/Clipper2 [f774daf1](https://github.com/PolyClipping/Clipper2/commit/f774daf1), [#13](https://github.com/PolyClipping/Clipper2/issues/13)); this also fixes upstream [#1083](https://github.com/AngusJohnson/Clipper2/issues/1083)
- `Engine`: edges leaving a shared vertex are ordered by direction (PolyClipping/Clipper2 [ec5f2d4c](https://github.com/PolyClipping/Clipper2/commit/ec5f2d4c), [#13](https://github.com/PolyClipping/Clipper2/issues/13))
- `Engine`: an intersection outside the scanbeam is moved onto the part of the flatter edge inside it (PolyClipping/Clipper2 [4a3bf641](https://github.com/PolyClipping/Clipper2/commit/4a3bf641))
- `Engine`: `topX` rounds the offset and then adds `bot.x`, local minima are sorted by y then x, intersections at the same point keep the order found, `checkJoinRight` uses 0.35 and `doSplitOp` keeps loops of half a unit of area or more, all as in C++
- `Engine`: a closed path with only two distinct points is ignored, as in C++, including one given with its closing point repeated
- `Engine`, `Offset`: `execute` into paths after `execute` into a `PolyTree` on the same clipper or `ClipperOffset` no longer runs in PolyTree mode
- `Engine`: a `zCallback` no longer changes the caller's input points
- `Core`: when every vertex of a path is on its parent, `path2ContainsPath1` tests the midpoints of the path's edges, relative to the path's own corner, before the bounds midpoint. A hole touching its owner at every vertex is nested under it and a ring that only shares an edge is not. C++ nests neither and C# both
- `Engine`: the `PolyTree` nesting test cleans an owner ring once, not once per touching hole; 10,000 holes touching a 60,000 point ring went from 10.1 s to 6.3 s
- `Engine`: a clipper run from inside a `zCallback` no longer disturbs the clipper that called it, which with open paths did not return; the open paths flag is held on each clipper
- `Engine`: `execute` returns `true` for `ClipType.NoClip`, and `ClipperD.execute` returns `false` after a failed sweep, both as in C++; nothing is built after a failed sweep
- `Engine`: `getBounds` no longer throws after a path of one point was added
- `Engine`: a horizontal's first output point keeps its z
- `RectClip`: an edge along the top or bottom of the rectangle and through its right corner is crossed at that corner, as in C++
- `Clipper`: a precision of 0 is no longer replaced by 2 in `unionD`, `rectClip` and `rectClipLines`
- `Clipper`: `stripDuplicates` and `stripNearDuplicates` keep the one point of a closed path of repeats, and `stripNearDuplicates` drops every closing point near the first, as in C++
- `Clipper`: `ramerDouglasPeuckerD` compares end points exactly, as in C++
- `Minkowski`: `sumD` and `diffD` round half away from zero when scaling, as everywhere else and as in C++
- `Triangulation`: a path that is entirely collinear, or whose edges keep returning to one vertex, no longer keeps `triangulate` from returning or runs it out of memory
- `Triangulation`: repeated points and spikes of no width are taken out of a path before it is walked. A spike beside a local minimum could give `success` with part of the polygon missing, and with `preserveCollinear` any spike gave `fail`. A path that is nothing but spikes is skipped
- `Triangulation`: an inconsistency met on self-touching rings is returned as `fail` instead of being thrown
- `Offset`: path sizes are compared exactly above 2^53, so two paths of nearly equal area no longer give a result that depends on their order
- `Offset`: square joins round as the other joins do, without throwing near the top of the safe integer range
- `Offset`: the cap of an open path is skipped for a delta of exactly the tolerance, as in C++
- `Core`, `Clipper`, `Offset`: coordinates are rounded half away from zero, as in C++, and are never `-0`; `midPoint` uses integer division; `ellipse` truncates its default steps, down to 3 at the least
- `Offset`: a polygon group without a closed path no longer flips the sign of delta for later groups or decides the solution's orientation (PolyClipping/Clipper2 [6c7d0830](https://github.com/PolyClipping/Clipper2/commit/6c7d0830), [ca30bebd](https://github.com/PolyClipping/Clipper2/commit/ca30bebd), [#9](https://github.com/PolyClipping/Clipper2/issues/9))
- `Offset`: `deltaCallback` gets the normals and arc steps of the single point path it is called for (PolyClipping/Clipper2 [6c7d0830](https://github.com/PolyClipping/Clipper2/commit/6c7d0830))
- `Offset`: a single point in a `Polygon` or `Joined` group is offset instead of being dropped

### Performance

- `Engine`: `PolyTree` nesting uses a `StripeIndex` for rings over 64 edges (PolyClipping/Clipper2 [884ba82](https://github.com/PolyClipping/Clipper2/commit/884ba82)); a 20,000 point ring with 2,000 holes went from 276 ms to 7.5 ms

### Changed

- `Offset`: **output is wound positively whatever the orientation of the input** (PolyClipping/Clipper2 [64a9ecc](https://github.com/PolyClipping/Clipper2/commit/64a9ecc), [#13](https://github.com/PolyClipping/Clipper2/issues/13)). Clockwise input used to give clockwise output; set `reverseSolution` or reverse the result to get that back
- `Engine`: **an exception thrown during `execute` now escapes it**, as in C++, instead of being caught and returned as `false`. The clipper is still cleaned up
- `Offset`: outers and holes are decided by exact area and containment, so a stray reversed sliver no longer flips a group; a hole that no outer encloses contributes nothing
- `Offset`: a delta below half a unit normalizes the winding of closed paths and returns open paths as given; a point or line in a `Polygon` group is removed by a negative delta. The closed paths go through a union, as in C++, so they are no longer returned as given: overlapping paths merge, collinear points go, and a delta of 0 is no longer a cheap pass-through
- `Offset`: a coordinate that is not a finite number throws a `RangeError` for every join and end type; it used to throw for some and return an empty result for others
- `Clipper`: **`rectClip` and `rectClipLines` take the decimal form only when a precision is given or the rect itself has a fraction**. They used to look only at the rect's left side, so a decimal rect starting on a whole number clipped decimal paths as integers. Decimal paths in a rect of whole numbers need `rectClipD` / `rectClipLinesD` or an explicit precision
- `Clipper`: `ellipse`, `stripDuplicates` and the scaling of decimal paths live in `Core`, so importing `ellipse` alone no longer pulls in the offsetter and the engine
- `Engine`, `Offset`: one threshold, `StripeIndex.defaultThreshold`, decides when a ring is indexed
- Dev dependencies: `vitest` 4.1.12, `typescript-eslint` 8.72.1, `minimatch` overridden to 11; `npm audit` reports no vulnerabilities
- Tests: the package loading tests rebuild `dist/` before each run
- `Offset`: removed the unused static `ClipperOffset.getLowestPathInfo` and `ClipperOffset.area`; `Clipper.area` gives the same area
- `Offset`: arc steps follow C++, so round joins with a delta under about 16 get fewer vertices; a single point is a circle only for a round join type; a closed path of identical points is offset as a point
- Clipping output can differ from 2.0.1-19 by one unit at intersection points. Compared with PolyClipping/Clipper2 C++ on random inputs, results are now identical in 99.9% of clipping cases (was 23%) and in all offset cases compared; the rest are holes kept by [#35](https://github.com/countertype/clipper2-ts/pull/35)
- Tests: `Polygons.txt` and its tolerance table are synced with upstream, and upstream's tests are ported from every file of its test suite that applies here

## [2.0.1-19]

### Fixed

- `Engine`: `union` no longer runs out of memory when consecutive horizontal edges reverse direction; the sweep direction is now re-read for each horizontal, as in C++ ([#36](https://github.com/countertype/clipper2-ts/pull/36))
- `Engine`: `doSplitOp` keeps a reversed split loop that lies inside the remaining path instead of discarding it, so `union` no longer fills a hole created by intersection rounding ([#35](https://github.com/countertype/clipper2-ts/pull/35), upstream [#1109](https://github.com/AngusJohnson/Clipper2/pull/1109)). The kept hole is owned by the remaining path, so `PolyTree` output nests it correctly
- `Engine`: `checkSplitOwner` guards against emptied OutRecs whose splits reference each other (PolyClipping/Clipper2 [f97d65db](https://github.com/PolyClipping/Clipper2/commit/f97d65db), upstream [#1084](https://github.com/AngusJohnson/Clipper2/issues/1084))
- `Offset`: empty paths no longer throw, and a 2 point `Joined` path no longer changes the end type of the paths that follow it (PolyClipping/Clipper2 [#9](https://github.com/PolyClipping/Clipper2/issues/9))
- `RectClip`: a path entering the rectangle through a vertex on its edge no longer drops the corner that follows; the location from the second intersection is now carried forward as in C# ([#37](https://github.com/countertype/clipper2-ts/issues/37))
- `RectClip`: intersections with a rectangle side keep the coordinate on that side exact instead of landing one unit inside after rounding (upstream [#1114](https://github.com/AngusJohnson/Clipper2/pull/1114), [#1095](https://github.com/AngusJohnson/Clipper2/issues/1095))
- Package loading: the ES module build is exported under the `default` condition, so `require('clipper2-ts')` works on Node.js 20.19+, 22.12+ and 23+ and in bundlers, including TypeScript CLI tools compiled to CommonJS ([#38](https://github.com/countertype/clipper2-ts/pull/38))

### Performance

- `Engine`: `resetHorzDirection` writes the horizontal's X bounds to fields instead of allocating a result object per call
- `Engine`: local minima are no longer queued as scanlines up front; `popScanline` merges the next minimum's y with the scanline list, and duplicate scanlines are popped together instead of being tracked in a `Set` (PolyClipping/Clipper2 [#2](https://github.com/PolyClipping/Clipper2/issues/2), upstream [#1115](https://github.com/AngusJohnson/Clipper2/pull/1115)). Offsets 5-9% faster, complex polygon unions 3-6% faster

## [2.0.1-18]

### Performance

- `Engine`: skip the intersection merge sort on scanbeams where the active edge list is already sorted (no intersections possible), and reuse the edge positions computed during that scan in `doTopOfScanbeam`
- `Engine`: cheaper hot-path predicates (`isHorizontal` via `dx`, reordered `checkJoinLeft`/`checkJoinRight` early-outs, early-exit bounding-box overlap test), head-only vertex list, and horizontal-segment compaction before sorting — benchmark suite ~11% faster overall, intersection/difference/xor operations up to 45% faster

## [2.0.1-17]

### Performance

- `Engine`: split polymorphic `isMaxima` dispatch into monomorphic `isMaximaVertex`/`isMaximaEdge` — eliminates `'flags' in` runtime type check in hot sweep paths (`doTopOfScanbeam`, `trimHorz`, `isValidAelOrder`)
- `Engine`: reduced small allocations in sweep hot paths around intersection sorting and active-edge swaps

## [2.0.1-16]

### Fixed

- `Engine`: invoke `zCallback` in `doSplitOp` after `getLineIntersectPt` ([#31](https://github.com/countertype/clipper2-ts/issues/31))

### Changed

- Bumped `brace-expansion`, `postcss`, and `vite` versions

## [2.0.1-15]

### Fixed

- `ClipperD`: `addPath` no longer applies scaling twice ([#27](https://github.com/countertype/clipper2-ts/issues/27), [#28](https://github.com/countertype/clipper2-ts/pull/28))

## [2.0.1-14]

### Fixed

- `Triangulation`: fixed failure on polygons with collinear vertex at local minimum (upstream [#1075](https://github.com/AngusJohnson/Clipper2/issues/1075)) — moved `locMinStack` push after the collinear skip check to prevent duplicate pushes that double-flip `innerLM`

### Performance

- `Triangulation`: 2.4–2.8x faster for 500+ vertex polygons via angle heuristic (Domiter & Zalik 2008 §3.2) that limits triangle fan extension, reducing unnecessary Lawson legalizations
- `Triangulation`: replaced BigInt in `segsIntersect` with exact Shewchuk orient2d predicates
- `Triangulation`: pre-allocated `forceLegal` edge arrays and inlined `areSafeDeltas` checks to reduce per-call allocation overhead

## [2.0.1-13]

### Fixed

- `Engine`: fixed sliver triangle union bug ([#21](https://github.com/countertype/clipper2-ts/issues/21), upstream [#1067](https://github.com/AngusJohnson/Clipper2/issues/1067)) — `cleanCollinear` now always calls `fixSelfIntersects`, and removed faulty micro self-intersection shortcut
- `Engine`/`RectClip`: fixed dead assignments flagged by `no-useless-assignment`

### Changed

- Upgraded eslint to v10, typescript-eslint to 8.56.1-alpha.3 (resolves minimatch ReDoS advisory)

## [2.0.1-12]

### Changed

- `Triangulation`: removed dead `horizontalBetween` checks (never reached in practice)

### Performance

- `Offset`: `hypotenuse` uses `x * x` instead of `Math.pow(x, 2)`

## [2.0.1-11]

### Fixed

- `Offset`: Z now propagates through all join types, open path caps, and single-point offsets
- `Core`: `getLineIntersectPt` endpoint copies now carry Z

## [2.0.1-10]

### Fixed

- Build/minifier compatibility: replaced BigInt literal syntax (eg `0n`) with cached `BigInt()` constants to avoid a `compress.evaluate` error in some consuming pipelines and terser versions

## [2.0.1-9]

### Quality

- `Engine`: ScanlineHeap siftUp/siftDown now use hole-sift pattern instead of destructuring swap (avoids temporary array allocation per swap step)
- `Core`: removed redundant `< 46341` fast path in `productsAreEqual` (`maxDeltaForSafeProduct` replaced it)
- Converted remaining TypeScript `namespace` declarations to plain `const` objects across Core.ts, Engine.ts, and Minkowski.ts`InternalClipper.UInt128Struct` preserved as a deprecated type alias for backward compatibility though it's unlikely anyone was using it
- Removed stale `OutPtPool` and `VertexPool` files from dist (no corresponding source)
- Added `exports` field to package.json for modern bundler resolution
- Froze `InvalidRect64` and `InvalidRectD` singletons with `Object.freeze`
- Added rolldown bundled/minified single-file dist (`dist/clipper2.min.mjs`)
- Added `type` modifiers to type-only re-exports in index.ts

### Performance

- `Engine`: removed debug ID counters from `OutPt` and `OutRec`
- `Engine`: `cleanCollinear` now skips `fixSelfIntersects` when no points were actually removed
- `Offset`: push `pathOut` directly into `solution` instead of spread-cloning it; the array is freshly allocated per output path so the copy was unnecessary
- `Core`/`Engine`: `getLineIntersectPt` returns `Point64 | null` instead of a `{ intersects, point }` wrapper object, eliminating an allocation on every intersection test
- `Engine`: `createIntersectNode` takes ownership of the point directly instead of copying it (the caller always passes a fresh allocation)
- `Engine`: `popScanline` returns `number | null` instead of a `{ success, y }` wrapper object, eliminating an allocation on every scanline transition in the main sweep loop
- `RectClip`: `getSegmentIntersection` returns `Point64 | null` instead of a wrapper object; `getIntersection` reuses a single result object instead of allocating per call
- `Core`: `roundToEven` rewritten to do `Math.round` first and only correct the rare exact-half case, removing unnecessary `Math.floor`/`Math.abs` from the hot `topX` path
- `Triangulation`: `removeEdgeFromVertex` uses swap-with-last-and-pop instead of `splice`


## [2.0.1-8]

### Fixed
- Triangulation: fixed overlapping triangles in polygons with holes ([#1062](https://github.com/AngusJohnson/Clipper2/issues/1062)) by correcting bridge-edge visibility check in `createInnerLocMinLooseEdge`
- Export `polyTreeToPaths64` and `polyTreeToPathsD` directly from index (previously only available via `Clipper` namespace)

## [2.0.1-7]

### Fixed
- Triangulation: stabilized Delaunay flip handling to prevent flip oscillations in edge-case inputs

### Changed
- Triangulation: added a safe-math pre-scan for speed when coordinates stay within safe integer range

### Added
- Triangulation: expanded test coverage for failure cases and edge conditions

## [2.0.1-6]

### Changed
- Removed `Clipper` namespace for better tree-shaking via [#11](https://github.com/countertype/clipper2-ts/pull/11), which was based on [#4](https://github.com/countertype/clipper2-ts/pull/4) to address [#3](https://github.com/countertype/clipper2-ts/issues/3)
  - Added `sideEffects: false` to package.json for same reason
- Updated eslint to v9 (flat config) to resolve moderate security vulnerability
  - Removed unused imports across source files

### Deprecated
- `Clipper` object export from `Clipper.js` - use named exports or `import * as Clipper` instead

## [2.0.1-5]

### Fixed
- Precision safety for large coordinates: BigInt fallback for intermediate calculations to prevent overflow beyond `MAX_SAFE_INTEGER`, with runtime errors when inputs exceed safe bounds ([#6](https://github.com/countertype/clipper2-ts/pull/6))

## [2.0.1-4]

### Fixed
- Fixed triangulation failures and infinite loops from upstream issues [#1055](https://github.com/AngusJohnson/Clipper2/issues/1055)/[#1056](https://github.com/AngusJohnson/Clipper2/issues/1056) (shared endpoints and near-collinear segments)

### Changed
- Rolled back precision safety changes from 2.0.1-3 while evaluating completeness and performance tradeoffs - current draft is happening in [#6](https://github.com/countertype/clipper2-ts/pull/6)

## [2.0.1-3]

### Changed
- BigInt fallback for intermediate calculations (cross products, dot products, area) to handle large-but-safe coordinate values correctly

## [2.0.1-2]

### Fixed 
- Fixed crash in `inflatePathsD` when given a zero-area ring — JS optional chaining returns `undefined` vs C#'s `null`, so changed `=== null` to `== null` in `addPathsToVertexList`

## [2.0.1-1]

### Added
- Interactive examples page with boolean operations, offsetting, triangulation, and Z-callback demos

### Changed
- Performance: closed-path-only fast paths, reduced object allocation in hot loops

## [2.0.1] - 2025-12-18

Current as of Clipper2 v2.0.1 ([21ebba0](https://github.com/AngusJohnson/Clipper2/commit/21ebba0))

### Changed
- Updated to track Clipper2 v2.0.1 (C++ DLL export updates only; no C# library changes)

## [2.0.0] - 2025-12-18

Current as of Clipper2 v2.0.0 ([f39457d](https://github.com/AngusJohnson/Clipper2/commit/f39457d))

### Fixed
- Fixed `triangulateD` to properly return error status when triangulation fails instead of always returning success

### Changed
- Updated `TriangulateResult` enum naming to use camelCase: `no_polygons` → `noPolygons`, `paths_intersect` → `pathsIntersect`
- Removed redundant `findLocMinIdx` call in triangulation path processing

## [1.5.4-8.578ca4d] - 2025-12-15

Current as of [578ca4d](https://github.com/AngusJohnson/Clipper2/commit/578ca4d)

### Added
- Z-coordinate support: `Point64` and `PointD` now support optional `z` property
- `ZCallback64` and `ZCallbackD` callback types for Z interpolation at intersections
- `zCallback` property on `Clipper64`, `ClipperD`, and `ClipperOffset` classes
- Triangulation support: constrained Delaunay triangulation (beta)
  - `triangulate(paths, useDelaunay)` for integer coordinates
  - `triangulateD(paths, decPlaces, useDelaunay)` for floating-point coordinates
  - `TriangulateResult` enum for result status
  - `Delaunay` class for advanced triangulation control
- Glyph benchmark: `benchmarks/glyph-e.bench.ts` to measure union performance on a flattened outline typical of font contours

### Changed
- `ClipperBase` scanline handling: added an adaptive array-backed scanline mode for small `minimaList` workloads, with automatic upgrade to the heap+set path when scanline count grows. This reduces overhead for small glyph-like unions while preserving existing behavior on larger inputs

## [1.5.4-6.9a869ba] - 2025-12-02

### Fixed
- Corrected 64-bit integer handling in `multiplyUInt64` by replacing unsafe `>>> 0` truncation with `BigInt` arithmetic. This fixes incorrect results for coordinates larger than 2^32

### Changed
- Optimized `productsAreEqual` and `crossProductSign` with fast paths for safe integer ranges (approx +/- 9e7), avoiding `BigInt` overhead for typical use cases
- Unrolled hot loops in `addPathsToVertexList` to standard `for` loops for improved V8 performance

## [1.5.4-5.9a869ba] - 2025-11-18

### Changed
- Modernized build to ES modules with NodeNext module resolution
- Updated to ES2022 target

## [1.5.4-4.9a869ba] - 2025-11-17

### Changed
- Package renamed from `@countertype/clipper2-ts` to `clipper2-ts` (no scope)

## [1.5.4-3.9a869ba] - 2025-11-17

### Changed
- Replaced the sorted scanline array in `ClipperBase` with a binary max-heap

## [1.5.4-2.9a869ba] - 2025-11-15

### Added
- Bounding box fast exit before expensive segment intersection checks

## [1.5.4-1.9a869ba] - 2025-11-14

### Added 
- Fast path in `productsAreEqual` for collinearity checks when coordinate values < 46341 (avoids BigInt overhead for typical cases while maintaining accuracy for larger values)

### Changed
- Inlined point equality checks in hot paths for performance

### Deprecated
- `createLocalMinima()` function (use `new LocalMinima()` constructor directly for better performance)

## [1.5.4] - 2025-11-08

Current as of [9a869ba](https://github.com/AngusJohnson/Clipper2/commit/9a869ba62a3a4f1eff52f4a19ae64da5d65ac939)

### Fixed
- Fixed iterator bug in `checkSplitOwner` that could cause crashes when splits array is modified during recursive iteration (#1029)

## [1.5.4] - 2025-10-25

Current as of [618c05c](https://github.com/AngusJohnson/Clipper2/commit/618c05cb1e610adedda52889d08903a753c5bf95)

### Changed
- Upgraded to Clipper2 1.5.4+ algorithm improvements
- Implemented `CrossProductSign` for better numerical stability with large coordinates
- Rewrote `SegmentsIntersect` using parametric approach for improved accuracy
- Fixed critical `TriSign` bug (changed `x > 1` to `x > 0`)
- Updated `PointInPolygon` to use `CrossProductSign` for better precision
- Added `GetLineIntersectPt` overload for PointD coordinates
- Renamed `getSegmentIntersectPt` to `getLineIntersectPt` for consistency

### Fixed
- 128-bit overflow protection in cross product calculations
- Improved handling of near-collinear points
- Better precision in edge cases with very large coordinate values

## [1.5.4] - 2025-09-19

Current as of [9741103](https://github.com/AngusJohnson/Clipper2/commit/97411032113572f620b513b9c23a455e7261583d)

### Added
- Initial TypeScript port of Clipper2 library
- Includes test suite with test data from original Clipper2

## Notes

This port is based on the C# version of Clipper2 by Angus Johnson. Original library: https://github.com/AngusJohnson/Clipper2
