/*******************************************************************************
* Author    :  Angus Johnson                                                   *
* Date      :  21 February 2026                                                *
* Website   :  https://www.angusj.com                                          *
* Copyright :  Angus Johnson 2010-2025                                         *
* Purpose   :  This is the main polygon clipping module                        *
* License   :  https://www.boost.org/LICENSE_1_0.txt                           *
*******************************************************************************/

import {
    Point64, Path64, PathD, Paths64, PathsD, Rect64,
    ClipType, PathType, FillRule, PointInPolygonResult,
    ZCallback64, ZCallbackD,
    InternalClipper, Rect64Utils, scalePathDTo64
  } from './Core.js';

// BigInt constants — avoid BigInt literal syntax (0n, 4n, etc.) to sidestep
// terser BigInt constant-folding issues in some consuming build setups.
const B0 = BigInt(0);
const B1 = BigInt(1);
const B4 = BigInt(4);

// Vertex: a pre-clipping data structure. It is used to separate polygons
// into ascending and descending 'bounds' (or sides) that start at local
// minima and ascend to a local maxima, before descending again.
export enum VertexFlags {
  None = 0,
  OpenStart = 1,
  OpenEnd = 2,
  LocalMax = 4,
  LocalMin = 8
}

// C# keeps scanlines in a sorted list; here we use a heap to avoid O(n) splices.
class ScanlineHeap {
private readonly data: number[] = [];

push(value: number): void {
  this.data.push(value);
  this.siftUp(this.data.length - 1);
}

peek(): number | null {
  return this.data.length === 0 ? null : this.data[0];
}

pop(): number | null {
  if (this.data.length === 0) return null;
  const max = this.data[0];
  const last = this.data.pop()!;
  if (this.data.length > 0) {
    this.data[0] = last;
    this.siftDown(0);
  }
  return max;
}

clear(): void {
  this.data.length = 0;
}

// Hole-sift: lift the value once, shift parents/children, then place.
// Avoids temporary array allocation from destructuring swap on every step.
private siftUp(index: number): void {
  const val = this.data[index];
  while (index > 0) {
    const parent = (index - 1) >> 1;
    if (this.data[parent] >= val) break;
    this.data[index] = this.data[parent];
    index = parent;
  }
  this.data[index] = val;
}

private siftDown(index: number): void {
  const length = this.data.length;
  const val = this.data[index];
  while (true) {
    const left = (index << 1) + 1;
    if (left >= length) break;
    const right = left + 1;
    // Pick the larger child
    let child = left;
    if (right < length && this.data[right] > this.data[left]) child = right;
    // If the larger child isn't greater than val, done
    if (this.data[child] <= val) break;
    this.data[index] = this.data[child];
    index = child;
  }
  this.data[index] = val;
}
}

export class Vertex {
  public readonly pt: Point64;
  public next: Vertex | null = null;
  public prev: Vertex | null = null;
  public flags: VertexFlags;

  constructor(pt: Point64, flags: VertexFlags, prev: Vertex | null) {
    this.pt = pt;
    this.flags = flags;
    this.prev = prev;
  }
}

export class LocalMinima {
  public readonly vertex: Vertex;
  public readonly polytype: PathType;
  public readonly isOpen: boolean;

  constructor(vertex: Vertex, polytype: PathType, isOpen: boolean = false) {
    this.vertex = vertex;
    this.polytype = polytype;
    this.isOpen = isOpen;
  }

  equals(other: LocalMinima | null): boolean {
    return other !== null && this.vertex === other.vertex;
  }
}

// deprecated: kept for backward compatibility, use new LocalMinima() directly
// (no longer used internally for performance)
export function createLocalMinima(vertex: Vertex, polytype: PathType, isOpen: boolean = false): LocalMinima {
  return new LocalMinima(vertex, polytype, isOpen);
}

// IntersectNode: a structure representing 2 intersecting edges.
// Intersections must be sorted so they are processed from the largest
// Y coordinates to the smallest while keeping edges adjacent.
export interface IntersectNode {
  readonly pt: Point64;
  readonly edge1: Active;
  readonly edge2: Active;
}

export function createIntersectNode(pt: Point64, edge1: Active, edge2: Active): IntersectNode {
  // In C# this copies pt (struct semantics), but our sole caller (addNewIntersectNode)
  // always passes a freshly-allocated point that goes out of scope immediately,
  // so we can take ownership directly and skip the copy.
  return { pt, edge1, edge2 };
}

// OutPt: vertex data structure for clipping solutions
export class OutPt {
  public pt: Point64;
  public next: OutPt | null;
  public prev: OutPt;
  public outrec: OutRec;
  public horz: HorzSegment | null;

  constructor(pt: Point64, outrec: OutRec) {
    this.pt = pt;
    this.outrec = outrec;
    this.next = this;
    this.prev = this;
    this.horz = null;
  }
}

export enum JoinWith { None, Left, Right }
export enum HorzPosition { Bottom, Middle, Top }

// OutRec: path data structure for clipping solutions
// Buckets a ring's edges into horizontal Y stripes so a PIP query only scans the
// stripe spanning pt.y (~O(sqrt n) vs O(n)). After KiCad's POLY_YSTRIPES_INDEX.
export class StripeIndex {
  // a ring with more vertices than this is worth indexing. The one figure serves PolyTree
  // nesting (as the default of pipIndexThreshold) and the offsetter.
  public static readonly defaultThreshold = 64;

  private edgeA: Point64[] = [];
  private edgeB: Point64[] = [];
  private stripes: number[][] = [];
  private yMin: number = 0;
  private stripeHeight: number = 1;
  private stripeCount: number = 1;

  public get edgeCount(): number { return this.edgeA.length; }
  public get empty(): boolean { return this.edgeA.length === 0; }

  // nb: only needs to be monotonic in y, which it is even where the subtraction
  // rounds, since an edge and a point between its ends then land in stripes in order
  private yToStripe(y: number): number {
    const s = Math.trunc((y - this.yMin) / this.stripeHeight);
    if (s < 0) return 0;
    if (s >= this.stripeCount) return this.stripeCount - 1;
    return s;
  }

  private build(edgeA: Point64[], edgeB: Point64[]): void {
    this.edgeA = edgeA;
    this.edgeB = edgeB;
    this.stripes = [];
    const cnt = edgeA.length;

    if (cnt === 0) {
      this.yMin = 0;
      this.stripeHeight = 1;
      this.stripeCount = 1;
      return;
    }

    let yMin = edgeA[0].y;
    let yMax = yMin;
    for (let i = 0; i < cnt; i++) {
      const ay = edgeA[i].y, by = edgeB[i].y;
      if (ay < yMin) yMin = ay;
      if (by < yMin) yMin = by;
      if (ay > yMax) yMax = ay;
      if (by > yMax) yMax = by;
    }
    this.yMin = yMin;

    // Brute force calls every point outside a zero-height ring, even one on the ring,
    // so decline it rather than answer IsOn.
    if (yMax === yMin) {
      this.edgeA = [];
      this.edgeB = [];
      return;
    }

    let stripeCount = Math.trunc(Math.sqrt(cnt));
    if (stripeCount < 1) stripeCount = 1;
    if (stripeCount > 65536) stripeCount = 65536;
    this.stripeCount = stripeCount;
    this.stripeHeight = Math.max(1, Math.floor((yMax - yMin + stripeCount - 1) / stripeCount));

    // Decline rings whose edges each span many stripes (tall "comb" edges); indexing
    // loses to brute force there. An empty index signals the fallback to callers.
    let totalRefs = 0;
    for (let i = 0; i < cnt; i++) {
      const ay = edgeA[i].y, by = edgeB[i].y;
      totalRefs += this.yToStripe(ay > by ? ay : by) - this.yToStripe(ay < by ? ay : by) + 1;
    }

    if (totalRefs > cnt * 8) {
      this.edgeA = [];
      this.edgeB = [];
      return;
    }

    const stripes: number[][] = new Array<number[]>(stripeCount);
    for (let s = 0; s < stripeCount; s++) stripes[s] = [];

    for (let i = 0; i < cnt; i++) {
      const ay = edgeA[i].y, by = edgeB[i].y;
      const sMin = this.yToStripe(ay < by ? ay : by);
      const sMax = this.yToStripe(ay > by ? ay : by);
      for (let s = sMin; s <= sMax; s++) stripes[s].push(i);
    }
    this.stripes = stripes;
  }

  public buildFromPath(path: Path64): void {
    const edgeA: Point64[] = [];
    const edgeB: Point64[] = [];
    const cnt = path.length;

    if (cnt >= 3) {
      for (let i = 0, j = cnt - 1; i < cnt; j = i++) {
        if (path[j].x !== path[i].x || path[j].y !== path[i].y) {
          edgeA.push(path[j]);
          edgeB.push(path[i]);
        }
      }
    }
    this.build(edgeA, edgeB);
  }

  public buildFromRing(op: OutPt | null): void {
    const edgeA: Point64[] = [];
    const edgeB: Point64[] = [];

    if (op !== null && op.next !== op && op.prev !== op.next) {
      let cur = op;
      do {
        const nxt = cur.next!;
        if (cur.pt.x !== nxt.pt.x || cur.pt.y !== nxt.pt.y) {
          edgeA.push(cur.pt);
          edgeB.push(nxt.pt);
        }
        cur = nxt;
      } while (cur !== op);
    }
    this.build(edgeA, edgeB);
  }

  public pointInPolygon(pt: Point64): PointInPolygonResult {
    if (this.edgeA.length === 0) return PointInPolygonResult.IsOutside;

    const stripe = this.stripes[this.yToStripe(pt.y)];
    const edgeA = this.edgeA, edgeB = this.edgeB;
    const px = pt.x, py = pt.y;
    let inside = false;

    for (let k = 0, len = stripe.length; k < len; k++) {
      const a = edgeA[stripe[k]];
      const b = edgeB[stripe[k]];

      // Skip edges that cannot meet the rightward ray: those wholly above or below the point, or wholly left of it.
      // (the cross product may need BigInt, so it is only taken for the rest)
      const aAbove = a.y > py, bAbove = b.y > py;
      if ((aAbove === bAbove && a.y !== py && b.y !== py) || (a.x < px && b.x < px)) continue;

      const cross = InternalClipper.crossProductSign(a, b, pt);

      // The skip above already bounds py and the upper x, so on-segment needs only the lower x.
      if (cross === 0 && px >= (a.x < b.x ? a.x : b.x)) {
        return PointInPolygonResult.IsOn;
      }

      // Half-open crossing so horizontal edges never affect parity (IsOn only).
      if (aAbove !== bAbove) {
        if (bAbove ? cross > 0 : cross < 0) inside = !inside;
      }
    }

    return inside ? PointInPolygonResult.IsInside : PointInPolygonResult.IsOutside;
  }
}

export class OutRec {
  public idx: number = 0;
  public owner: OutRec | null = null;
  public frontEdge: Active | null = null;
  public backEdge: Active | null = null;
  public pts: OutPt | null = null;
  public polypath: PolyPathBase | null = null;
  public bounds: Rect64 = { left: 0, top: 0, right: 0, bottom: 0 };
  public path: Path64 = [];
  public isOpen: boolean = false;
  public splits: number[] | null = null;
  public recursiveSplit: OutRec | null = null;
  // the sweep's type for a ring it closed, until a split or redirect makes it stale
  public isSweepRing: boolean = false;
  public isSweepOuter: boolean = false;
  // placed where the sweep nests it, so rings the sweep put beside it can share its parent
  public nestsAsSweep: boolean = false;
  // joined into its owner before closing, so the sweep nests rings beside it as beside its owner
  public isJoined: boolean = false;
  // emptied other than by a join, so its owner doesn't stand in for it
  public isDisposed: boolean = false;
  // TS: some point of the ring is off an edge that put it there, as a rounded crossing is. A ring without one lies
  // exactly on input edges, so a very small triangle of it is a region of the input and is kept
  public hasRoundedPt: boolean = false;
  // TS: cleanCollinear has run on it, so its points are as they will be returned
  public isCleaned: boolean = false;
  // Lazily built during PolyTree nesting; only valid once pts is stable.
  public pipIndex: StripeIndex | null = null;
  // Cleaned copy of pts for the containment fallback; same lifetime as pipIndex.
  public cleanPath: Path64 | null = null;
}

// TS: a very small triangle whose centroid resolveRegions tests, and the windings counted around it. The centroid is
// held in thirds of a unit from the corner a, so that it and every vertex measured the same way are whole numbers
class RegionQuery {
  public readonly ax: number;
  public readonly ay: number;
  public readonly qx: number;
  public readonly qy: number;
  // the centroid to within a unit, for finding it
  public readonly x: number;
  public readonly y: number;
  // the whole y at or just below the centroid
  public readonly height: number;
  public readonly isOuter: boolean;
  public subj = 0;
  public clip = 0;
  public others = 0;

  constructor(public readonly ring: OutRec) {
    const op = ring.pts!;
    const a = op.pt, b = op.next!.pt, c = op.prev.pt;
    const bx = b.x - a.x, by = b.y - a.y, cx = c.x - a.x, cy = c.y - a.y;
    this.ax = a.x;
    this.ay = a.y;
    this.qx = bx + cx;
    this.qy = by + cy;
    this.x = a.x + this.qx / 3;
    this.y = a.y + this.qy / 3;
    this.height = a.y + Math.floor(this.qy / 3);
    this.isOuter = bx * cy - by * cx > 0;
    // too long for its centroid to be exact, so it is left undecided and dropped
    const limit = 1125899906842624; // 2^50
    if (Math.abs(bx) > limit || Math.abs(by) > limit || Math.abs(cx) > limit || Math.abs(cy) > limit) this.subj = NaN;
  }
}

// TS: the regions bucketed by centroid on a grid of about one cell each, to find those within a rectangle
class RegionGrid {
  private readonly cells: RegionQuery[][] = [];
  private readonly byHeight: RegionQuery[];
  // cells along each side
  private readonly count: number;
  private readonly left: number;
  private readonly top: number;
  private readonly cellWidth: number;
  private readonly cellHeight: number;

  constructor(regions: RegionQuery[]) {
    let left = regions[0].x, right = left, top = regions[0].y, bottom = top;
    for (const region of regions) {
      if (region.x < left) left = region.x;
      else if (region.x > right) right = region.x;
      if (region.y < top) top = region.y;
      else if (region.y > bottom) bottom = region.y;
    }
    this.count = Math.ceil(Math.sqrt(regions.length));
    this.left = left;
    this.top = top;
    this.cellWidth = Math.max(1, (right - left) / this.count);
    this.cellHeight = Math.max(1, (bottom - top) / this.count);
    for (let i = this.count * this.count; i > 0; i--) this.cells.push([]);
    for (const region of regions) this.cells[this.row(region.y) * this.count + this.column(region.x)].push(region);
    this.byHeight = regions.slice().sort(RegionGrid.compareHeights);
  }

  private column(x: number): number {
    const i = Math.floor((x - this.left) / this.cellWidth);
    return i < 0 ? 0 : i >= this.count ? this.count - 1 : i;
  }

  private row(y: number): number {
    const i = Math.floor((y - this.top) / this.cellHeight);
    return i < 0 ? 0 : i >= this.count ? this.count - 1 : i;
  }

  // returns, sorted by height, the regions whose centroids are within a unit of the bounds, and perhaps others.
  // Bounds over a large share of the grid get every region, which costs less than picking and sorting most of them.
  // Otherwise the regions are listed in scratch
  public within(bounds: Rect64, scratch: RegionQuery[]): RegionQuery[] {
    const left = bounds.left - 1, top = bounds.top - 1, right = bounds.right + 1, bottom = bounds.bottom + 1;
    const firstColumn = this.column(left), lastColumn = this.column(right);
    const firstRow = this.row(top), lastRow = this.row(bottom);
    if ((lastColumn - firstColumn + 1) * (lastRow - firstRow + 1) * 4 > this.cells.length) return this.byHeight;

    scratch.length = 0;
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        for (const region of this.cells[row * this.count + column]) {
          if (region.x >= left && region.x <= right && region.y >= top && region.y <= bottom) scratch.push(region);
        }
      }
    }
    if (scratch.length > 1) scratch.sort(RegionGrid.compareHeights);
    return scratch;
  }

  private static compareHeights(r1: RegionQuery, r2: RegionQuery): number {
    return r1.height - r2.height;
  }
}

export class HorzSegment {
  public leftOp: OutPt | null;
  public rightOp: OutPt | null;
  public leftToRight: boolean;

  constructor(op: OutPt) {
    this.leftOp = op;
    this.rightOp = null;
    this.leftToRight = true;
  }
}

export class HorzJoin {
  public op1: OutPt | null;
  public op2: OutPt | null;

  constructor(ltor: OutPt, rtol: OutPt) {
    this.op1 = ltor;
    this.op2 = rtol;
  }
}

function compareHorzSegments(hs1: HorzSegment, hs2: HorzSegment): number {
  if (hs1.rightOp === null) {
    return hs2.rightOp === null ? 0 : 1;
  }
  if (hs2.rightOp === null) return -1;
  return hs1.leftOp!.pt.x - hs2.leftOp!.pt.x;
}

function compareIntersectNodes(a: IntersectNode, b: IntersectNode): number {
  if (a.pt.y !== b.pt.y) return (a.pt.y > b.pt.y) ? -1 : 1;
  if (a.pt.x !== b.pt.x) return (a.pt.x < b.pt.x) ? -1 : 1;
  // intersections at the same point keep the order they were found in, as in C++
  // (Array.prototype.sort is stable); their order changes the output
  return 0;
}

///////////////////////////////////////////////////////////////////
// Important: UP and DOWN here are premised on Y-axis positive down
// displays, which is the orientation used in Clipper's development.
///////////////////////////////////////////////////////////////////

export class Active {
  public bot: Point64 = { x: 0, y: 0 };
  public top: Point64 = { x: 0, y: 0 };
  public curX: number = 0; // current (updated at every new scanline) - keep as number but ensure integer precision
  public dx: number = 0;
  public windDx: number = 0; // 1 or -1 depending on winding direction
  public windCount: number = 0;
  public windCount2: number = 0; // winding count of the opposite polytype
  public outrec: OutRec | null = null;

  // AEL: 'active edge list' (Vatti's AET - active edge table)
  //     a linked list of all edges (from left to right) that are present
  //     (or 'active') within the current scanbeam (a horizontal 'beam' that
  //     sweeps from bottom to top over the paths in the clipping operation).
  public prevInAEL: Active | null = null;
  public nextInAEL: Active | null = null;

  // next horizontal waiting to be processed (see pushHorz)
  public nextInSEL: Active | null = null;
  // next edge ending at the top of the scanbeam (see ClipperBase.topEdges)
  public nextAtTop: Active | null = null;
  public vertexTop: Vertex | null = null;
  public localMin: LocalMinima | null = null; // the bottom of an edge 'bound' (also Vatti)
  public isLeftBound: boolean = false;
  public joinWith: JoinWith = JoinWith.None;
}

// Plain object replaces namespace to avoid IIFE wrapper in tsc output.
export const ClipperEngine = {
  addLocMin(vert: Vertex, polytype: PathType, isOpen: boolean, minimaList: LocalMinima[]): void {
    // make sure the vertex is added only once ...
    if ((vert.flags & VertexFlags.LocalMin) !== VertexFlags.None) return;
    vert.flags |= VertexFlags.LocalMin;

    const lm = new LocalMinima(vert, polytype, isOpen);
    minimaList.push(lm);
  },

  addPathsToVertexList(
    paths: Paths64, 
    polytype: PathType, 
    isOpen: boolean,
    minimaList: LocalMinima[], 
    vertexList: Vertex[]
  ): void {
    for (let i = 0, len = paths.length; i < len; i++) {
      const path = paths[i];
      let v0: Vertex | null = null;
      let prevV: Vertex | null = null;
      
      // nb: vertexList holds only each path's head vertex; the rest of the
      // chain stays reachable through the next/prev links
      let prevPt: Point64 | null = null;
      for (let j = 0, len2 = path.length; j < len2; j++) {
        const pt = path[j];
        if (v0 === null) {
          v0 = new Vertex(pt, VertexFlags.None, null);
          prevV = v0;
          prevPt = pt;
        } else if (!(prevPt!.x === pt.x && prevPt!.y === pt.y)) { // ie skips duplicates
          const currV: Vertex = new Vertex(pt, VertexFlags.None, prevV);
          prevV!.next = currV;
          prevV = currV;
          prevPt = pt;
        }
      }

      if (prevV?.prev == null) continue;
      if (!isOpen && prevV!.pt.x === v0!.pt.x && prevV!.pt.y === v0!.pt.y) prevV = prevV!.prev;
      prevV!.next = v0;
      v0!.prev = prevV;
      // (listed only once it is a ring, so getBounds can walk every listed vertex)
      vertexList.push(v0!);
      // a closed path needs 3 vertices
      // TS: tested after the closing duplicate is dropped, so [A, B, A] is skipped too
      if (!isOpen && v0!.next === v0!.prev) continue;

      // OK, we have a valid path
      let goingUp: boolean;
      if (isOpen) {
        let currV = v0!.next;
        while (currV !== v0 && currV!.pt.y === v0!.pt.y)
          currV = currV!.next;
        goingUp = currV!.pt.y <= v0!.pt.y;
        if (goingUp) {
          v0!.flags = VertexFlags.OpenStart;
          ClipperEngine.addLocMin(v0!, polytype, true, minimaList);
        } else {
          v0!.flags = VertexFlags.OpenStart | VertexFlags.LocalMax;
        }
      } else { // closed path
        prevV = v0!.prev;
        while (prevV !== v0 && prevV!.pt.y === v0!.pt.y)
          prevV = prevV!.prev;
        if (prevV === v0)
          continue; // only open paths can be completely flat
        goingUp = prevV!.pt.y > v0!.pt.y;
      }

      const goingUp0 = goingUp;
      prevV = v0;
      let currV = v0!.next;
      while (currV !== v0) {
        if (currV!.pt.y > prevV!.pt.y && goingUp) {
          prevV!.flags |= VertexFlags.LocalMax;
          goingUp = false;
        } else if (currV!.pt.y < prevV!.pt.y && !goingUp) {
          goingUp = true;
          ClipperEngine.addLocMin(prevV!, polytype, isOpen, minimaList);
        }
        prevV = currV;
        currV = currV!.next;
      }

      if (isOpen) {
        prevV!.flags |= VertexFlags.OpenEnd;
        if (goingUp)
          prevV!.flags |= VertexFlags.LocalMax;
        else
          ClipperEngine.addLocMin(prevV!, polytype, isOpen, minimaList);
      } else if (goingUp !== goingUp0) {
        if (goingUp0) ClipperEngine.addLocMin(prevV!, polytype, false, minimaList);
        else prevV!.flags |= VertexFlags.LocalMax;
      }
    }
  },
};

export class ReuseableDataContainer64 {
  private readonly minimaList: LocalMinima[];
  private readonly vertexList: Vertex[];

  constructor() {
    this.minimaList = [];
    this.vertexList = [];
  }

  public clear(): void {
    this.minimaList.length = 0;
    this.vertexList.length = 0;
  }

  public addPaths(paths: Paths64, pt: PathType, isOpen: boolean): void {
    ClipperEngine.addPathsToVertexList(paths, pt, isOpen, this.minimaList, this.vertexList);
  }
}

export abstract class PolyPathBase {
  protected parent: PolyPathBase | null;
  protected children: PolyPathBase[] = [];

  constructor(parent: PolyPathBase | null = null) {
    this.parent = parent;
  }

  public get isHole(): boolean {
    return this.getIsHole();
  }

  private getLevel(): number {
    let result = 0;
    let pp = this.parent;
    while (pp !== null) {
      ++result;
      pp = pp.parent;
    }
    return result;
  }

  public get level(): number {
    return this.getLevel();
  }

  private getIsHole(): boolean {
    const lvl = this.getLevel();
    return lvl !== 0 && (lvl & 1) === 0;
  }

  public get count(): number {
    return this.children.length;
  }

  public abstract addChild(p: Path64): PolyPathBase;

  public clear(): void {
    this.children.length = 0;
  }

  // A PolyTree nests as deep as its input does, so the walks over one keep their path down the tree in arrays instead
  // of recursing once per level

  // Adds each child's subtree total to its parent's running sum in child order, as a recursive sum would, so the
  // result is the same double
  protected static subtreeArea<T extends PolyPathBase>(root: T, areaOf: (node: T) => number): number {
    if (root.children.length === 0) return areaOf(root);

    const nodes: PolyPathBase[] = [root];
    const next: number[] = [0];
    const sums: number[] = [areaOf(root)];

    for (;;) {
      const top = nodes.length - 1;
      const node = nodes[top];

      if (next[top] < node.children.length) {
        const child = node.children[next[top]++];
        nodes.push(child);
        next.push(0);
        sums.push(areaOf(child as T));
        continue;
      }

      const sum = sums[top];
      if (top === 0) return sum;
      nodes.pop();
      next.pop();
      sums.pop();
      sums[top - 1] += sum;
    }
  }

  private describe(idx: number, level: number): string {
    const padding = "  ".repeat(level);
    const plural = this.children.length === 1 ? "" : "s";

    return (level & 1) === 0 ?
      `${padding}+- hole (${idx}) contains ${this.children.length} nested polygon${plural}.\n` :
      `${padding}+- polygon (${idx}) contains ${this.children.length} hole${plural}.\n`;
  }

  public toString(): string {
    if (this.level > 0) return ""; // only accept tree root
    const plural = this.children.length === 1 ? "" : "s";
    let result = `Polytree with ${this.children.length} polygon${plural}.\n`;
    const nodes: PolyPathBase[] = [this];
    const next: number[] = [0];

    while (nodes.length > 0) {
      const top = nodes.length - 1;
      const node = nodes[top];

      if (next[top] === node.children.length) {
        nodes.pop();
        next.pop();
        continue;
      }

      const idx = next[top]++;
      const child = node.children[idx];
      // a childless node has no line
      if (child.children.length === 0) continue;

      result += child.describe(idx, nodes.length);
      nodes.push(child);
      next.push(0);
    }

    return result + '\n';
  }
}

export class PolyPath64 extends PolyPathBase {
  public polygon: Path64 | null = null; // polytree root's polygon == null

  constructor(parent: PolyPathBase | null = null) {
    super(parent);
  }

  public get poly(): Path64 | null {
    return this.polygon;
  }

  public addChild(p: Path64): PolyPathBase {
    const newChild = new PolyPath64(this);
    newChild.polygon = p;
    this.children.push(newChild);
    return newChild;
  }

  public child(index: number): PolyPath64 {
    if (index < 0 || index >= this.children.length) {
      throw new Error("Index out of range");
    }
    return this.children[index] as PolyPath64;
  }

  public area(): number {
    return PolyPathBase.subtreeArea<PolyPath64>(this, node => node.polygon === null ? 0 : Clipper.area(node.polygon));
  }
}

export class PolyPathD extends PolyPathBase {
  // TS: the scale the clipper multiplied by, as in C#; C++ keeps its inverse here
  public scale: number = 1.0;
  private polygon: PathD | null = null;

  constructor(parent: PolyPathBase | null = null) {
    super(parent);
  }

  public get poly(): PathD | null {
    return this.polygon;
  }

  public addChild(p: Path64): PolyPathBase {
    const newChild = new PolyPathD(this);
    newChild.scale = this.scale;
    newChild.polygon = Clipper.scalePathD(p, 1 / this.scale);
    this.children.push(newChild);
    return newChild;
  }

  public addChildD(p: PathD): PolyPathBase {
    const newChild = new PolyPathD(this);
    newChild.scale = this.scale;
    newChild.polygon = p;
    this.children.push(newChild);
    return newChild;
  }

  public child(index: number): PolyPathD {
    if (index < 0 || index >= this.children.length) {
      throw new Error("Index out of range");
    }
    return this.children[index] as PolyPathD;
  }

  public area(): number {
    return PolyPathBase.subtreeArea<PolyPathD>(this, node => node.polygon === null ? 0 : Clipper.areaD(node.polygon));
  }
}

export class PolyTree64 extends PolyPath64 {}

export class PolyTreeD extends PolyPathD {
  public get scaleValue(): number {
    return this.scale;
  }
}

export class ClipperBase {

  protected cliptype: ClipType = ClipType.NoClip;
  protected fillrule: FillRule = FillRule.EvenOdd;
  protected actives: Active | null = null;
  protected sel: Active | null = null;
  // X bounds of the horizontal being processed, written by resetHorzDirection
  // (C# passes these as 'out' parameters)
  private horzLeft = 0;
  private horzRight = 0;
  protected readonly minimaList: LocalMinima[] = [];
  protected readonly intersectList: IntersectNode[] = [];
  protected readonly vertexList: Vertex[] = [];
  // TS: the reusable data attached since the last clear()
  private readonly attachedData = new Set<ReuseableDataContainer64>();
  protected readonly outrecList: OutRec[] = [];
  protected readonly scanlineHeap = new ScanlineHeap();
  // For very small inputs, a heap + set can cost more than it saves.
  // Use an array-based scanline mode initially, and upgrade to heap+set
  // automatically if the scanline list grows beyond a threshold.
  protected readonly scanlineArr: number[] = [];
  protected useScanlineArray: boolean = false;
  protected readonly horzSegList: HorzSegment[] = [];
  protected readonly horzJoinList: HorzJoin[] = [];
  protected currentLocMin: number = 0;
  // y of minimaList[currentLocMin], cached so popScanline doesn't chase
  // minimaList -> vertex -> pt on every call. hasLocMin is false once all
  // minima are consumed (an integer sentinel keeps the field a Smi for V8).
  private nextLocMinY: number = 0;
  private hasLocMin: boolean = false;
  protected currentBotY: number = 0;
  // True when every active edge's curX already equals topX(edge, topY) for the
  // scanbeam top being processed (set by buildIntersectList when its scan
  // finds no inversions, i.e. no intersections; consumed by doTopOfScanbeam).
  private curXValidAtTop: boolean = false;
  // Edges ending at the top of the scanbeam, chained in AEL order through nextAtTop.
  // Used only by the doTopOfScanbeam that follows a scan without inversions.
  private topEdges: Active | null = null;
  // AEL positions [selLo, selHi), starting at edge selFirst, whose curX order is broken. Edges outside every window
  // are already in place. selMaxX is the largest curX before the window's last edge
  private readonly selLo: number[] = [];
  private readonly selHi: number[] = [];
  private readonly selMaxX: number[] = [];
  private readonly selFirst: Active[] = [];
  // edges by AEL position, filled only inside the windows
  private readonly selOrder: Active[] = [];
  protected isSortedMinimaList: boolean = false;
  // When there are no open paths, a lot of open-path branching becomes dead code,
  // and the sweep short-circuits on this. Held on each clipper, as in C++.
  protected hasOpenPaths: boolean = false;
  protected usingPolytree: boolean = false;
  protected succeeded: boolean = false;

  // Cache Z callback for the duration of an execute to avoid repeated virtual calls
  // to getZCallback() in hot paths.
  protected zCallbackInternal: ZCallback64 | ZCallbackD | undefined = undefined;
  // points that split and the join checks make at a crossing, which intersectEdges
  // does not pass to setZ; collected only while a crossing is processed with a Z callback
  private collectCrossingOps: boolean = false;
  private readonly crossingOps: OutPt[] = [];
  // y ranges of input that the sweep crosses without the active edge list emptying,
  // sorted by top and built on first use: [top, bottom, 1 if small else 0] per band
  private readonly sweepBands: number[] = [];
  // TS: the vertices of the closed input paths and a hash table of their places in that list, built once a run has
  // asked hasInputSide a few times, which inputSideScans counts
  private readonly inputVertices: Vertex[] = [];
  private inputTable: Int32Array | null = null;
  private inputSideScans = 0;
  // TS: the very small triangles waiting on resolveRegions while it cleans the rings
  private pendingRegions: OutRec[] | null = null;

  public preserveCollinear: boolean = true;
  public reverseSolution: boolean = false;
  // Ring edge count below which a StripeIndex does not pay off when nesting a PolyTree;
  // brute force instead. 64 is upstream's empirical break-even. Also a testing knob:
  // high forces brute-force nesting, low forces stripe indexing.
  public pipIndexThreshold: number = StripeIndex.defaultThreshold;

  constructor() {}

  // Z-coordinate callback support
  // Override in subclasses (Clipper64/ClipperD) to provide callback
  protected getZCallback(): ZCallback64 | ZCallbackD | undefined {
    return undefined;
  }

  private xyEqual(pt1: Point64, pt2: Point64): boolean {
    return pt1.x === pt2.x && pt1.y === pt2.y;
  }

  private setZ(ae1: Active, ae2: Active, op: OutPt): void {
    const zCallback = this.zCallbackInternal;
    if (!zCallback) return;

    // TS: points are shared with the input, not copied as in C++, so the output
    // point gets its own copy before z is written
    const intersectPt: Point64 = { x: op.pt.x, y: op.pt.y, z: 0 };
    op.pt = intersectPt;

    // prioritize subject vertices over clip vertices
    // and pass the subject vertices before clip vertices in the callback
    if (ClipperBase.getPolyType(ae1) === PathType.Subject) {
      if (this.xyEqual(intersectPt, ae1.bot)) {
        intersectPt.z = ae1.bot.z ?? 0;
      } else if (this.xyEqual(intersectPt, ae1.top)) {
        intersectPt.z = ae1.top.z ?? 0;
      } else if (this.xyEqual(intersectPt, ae2.bot)) {
        intersectPt.z = ae2.bot.z ?? 0;
      } else if (this.xyEqual(intersectPt, ae2.top)) {
        intersectPt.z = ae2.top.z ?? 0;
      } else {
        intersectPt.z = 0; // DefaultZ
      }
      zCallback(ae1.bot, ae1.top, ae2.bot, ae2.top, intersectPt);
    } else {
      if (this.xyEqual(intersectPt, ae2.bot)) {
        intersectPt.z = ae2.bot.z ?? 0;
      } else if (this.xyEqual(intersectPt, ae2.top)) {
        intersectPt.z = ae2.top.z ?? 0;
      } else if (this.xyEqual(intersectPt, ae1.bot)) {
        intersectPt.z = ae1.bot.z ?? 0;
      } else if (this.xyEqual(intersectPt, ae1.top)) {
        intersectPt.z = ae1.top.z ?? 0;
      } else {
        intersectPt.z = 0; // DefaultZ
      }
      zCallback(ae2.bot, ae2.top, ae1.bot, ae1.top, intersectPt);
    }
  }

  // Calls setZ for each collected point it has not reached. setZ replaces a point's
  // pt with a copy, so a point still holding pt itself has not been reached.
  private setCrossingZ(ae1: Active, ae2: Active, pt: Point64): void {
    this.collectCrossingOps = false;
    const ops = this.crossingOps;
    if (ops.length === 0) return;
    // the open edge first, as intersectEdges passes them
    const first = ClipperBase.isOpen(ae2) ? ae2 : ae1;
    const second = first === ae1 ? ae2 : ae1;
    for (let i = 0; i < ops.length; i++) {
      if (ops[i].pt === pt) this.setZ(first, second, ops[i]);
    }
    ops.length = 0;
  }

  // Helper functions
  private static isOdd(val: number): boolean {
    return (val & 1) !== 0;
  }

private static isHotEdge(ae: Active): boolean {
  return ae.outrec != null;
}

  private static isOpen(ae: Active): boolean {
    return ae.localMin!.isOpen;
  }

  private static isOpenEnd(ae: Active): boolean {
    return ae.localMin!.isOpen &&
      ClipperBase.isOpenEndVertex(ae.vertexTop!);
  }

  private static isOpenEndVertex(v: Vertex): boolean {
    return (v.flags & (VertexFlags.OpenStart | VertexFlags.OpenEnd)) !== VertexFlags.None;
  }

  private static getPrevHotEdge(ae: Active): Active | null {
    let prev = ae.prevInAEL;
    while (prev !== null && (prev.localMin!.isOpen || !ClipperBase.isHotEdge(prev))) {
      prev = prev.prevInAEL;
    }
    return prev;
  }

private static isFront(ae: Active): boolean {
  return ae === ae.outrec!.frontEdge;
}

  /*******************************************************************************
  *  Dx:                             0(90deg)                                    *
  *                                  |                                           *
  *               +inf (180deg) <--- o ---> -inf (0deg)                          *
  *******************************************************************************/

  private static getDx(pt1: Point64, pt2: Point64): number {
    const dy = pt2.y - pt1.y;
    if (dy !== 0) {
      return (pt2.x - pt1.x) / dy;
    }
    return pt2.x > pt1.x ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }

private static topX(ae: Active, currentY: number): number {
  if ((currentY === ae.top.y) || (ae.top.x === ae.bot.x)) return ae.top.x;
  if (currentY === ae.bot.y) return ae.bot.x;

  // use MidpointRounding.ToEven in order to explicitly match the nearbyint behaviour on the C++ side.
  // The offset is rounded and then added to bot.x, as in C++ and C#: rounding the sum
  // resolves an exact half differently when bot.x is odd
  return ae.bot.x + InternalClipper.roundToEven(ae.dx * (currentY - ae.bot.y));
}

  private static isHorizontal(ae: Active): boolean {
    // dx is ±Infinity iff top.y === bot.y (see getDx); every mutation of
    // bot/top must be followed by setDx() for this to hold.
    return ae.dx === Number.NEGATIVE_INFINITY || ae.dx === Number.POSITIVE_INFINITY;
  }

  private static isHeadingRightHorz(ae: Active): boolean {
    return ae.dx === Number.NEGATIVE_INFINITY;
  }

  private static isHeadingLeftHorz(ae: Active): boolean {
    return ae.dx === Number.POSITIVE_INFINITY;
  }

  private static getPolyType(ae: Active): PathType {
    return ae.localMin!.polytype;
  }

  private static isSamePolyType(ae1: Active, ae2: Active): boolean {
    return ae1.localMin!.polytype === ae2.localMin!.polytype;
  }

  private static setDx(ae: Active): void {
    ae.dx = ClipperBase.getDx(ae.bot, ae.top);
  }

  private static nextVertex(ae: Active): Vertex {
    return ae.windDx > 0 ? ae.vertexTop!.next! : ae.vertexTop!.prev!;
  }

  private static prevPrevVertex(ae: Active): Vertex {
    return ae.windDx > 0 ? ae.vertexTop!.prev!.prev! : ae.vertexTop!.next!.next!;
  }

  private static isMaximaVertex(v: Vertex): boolean {
    return (v.flags & VertexFlags.LocalMax) !== VertexFlags.None;
  }

  private static isMaximaEdge(ae: Active): boolean {
    return (ae.vertexTop!.flags & VertexFlags.LocalMax) !== VertexFlags.None;
  }

  private static getMaximaPair(ae: Active): Active | null {
    let ae2 = ae.nextInAEL;
    while (ae2 !== null) {
      if (ae2.vertexTop === ae.vertexTop) return ae2; // Found!
      ae2 = ae2.nextInAEL;
    }
    return null;
  }

  // optimization (not in C# reference): fast bounding box overlap check for segment intersection
  private boundingBoxesOverlap(p1: Point64, p2: Point64, p3: Point64, p4: Point64): boolean {
    // segment 1: p1-p2, segment 2: p3-p4
    const min1x = p1.x < p2.x ? p1.x : p2.x;
    const max2x = p3.x > p4.x ? p3.x : p4.x;
    if (max2x < min1x) return false;
    const max1x = p1.x > p2.x ? p1.x : p2.x;
    const min2x = p3.x < p4.x ? p3.x : p4.x;
    if (max1x < min2x) return false;

    const min1y = p1.y < p2.y ? p1.y : p2.y;
    const max2y = p3.y > p4.y ? p3.y : p4.y;
    if (max2y < min1y) return false;
    const max1y = p1.y > p2.y ? p1.y : p2.y;
    const min2y = p3.y < p4.y ? p3.y : p4.y;
    return max1y >= min2y;
  }

  protected clearSolutionOnly(): void {
    while (this.actives !== null) this.deleteFromAEL(this.actives);
    this.scanlineHeap.clear();
    this.scanlineArr.length = 0;
    this.disposeIntersectNodes();
    this.outrecList.length = 0;
    this.horzSegList.length = 0;
    this.horzJoinList.length = 0;
    this.collectCrossingOps = false;
    this.crossingOps.length = 0;
    this.sweepBands.length = 0;
    this.inputVertices.length = 0;
    this.inputTable = null;
    this.inputSideScans = 0;
    this.pendingRegions = null;
    this.topEdges = null;
    this.selFirst.length = 0;
    this.selOrder.length = 0;
  }

  public clear(): void {
    this.clearSolutionOnly();
    this.minimaList.length = 0;
    this.vertexList.length = 0;
    this.attachedData.clear();
    this.currentLocMin = 0;
    this.isSortedMinimaList = false;
    this.hasOpenPaths = false;
  }

  protected reset(): void {
    if (!this.isSortedMinimaList) {
      // by descending y, then ascending x as in C++ (#594)
      this.minimaList.sort((a, b) =>
        (b.vertex.pt.y - a.vertex.pt.y) || (a.vertex.pt.x - b.vertex.pt.x));
      this.isSortedMinimaList = true;
    }

    this.scanlineHeap.clear();
    this.scanlineArr.length = 0;
    // Heuristic: local minima count correlates with number of scanlines and
    // scanline insert/pop activity. For glyph-like inputs, this is typically small.
    this.useScanlineArray = this.minimaList.length <= 16;
    // the local minima aren't added to the scanline list since they're already
    // sorted, instead popScanline() merges them with the scanline list

    this.currentBotY = 0;
    this.currentLocMin = 0;
    this.hasLocMin = this.minimaList.length > 0;
    this.nextLocMinY = this.hasLocMin ? this.minimaList[0].vertex.pt.y : 0;
    this.actives = null;
    this.sel = null;
    this.curXValidAtTop = false;
    this.succeeded = true;
  }

  private upgradeScanlineStructureFromArray(): void {
    // Convert scanlineArr -> scanlineHeap
    const arr = this.scanlineArr;
    for (let i = 0, len = arr.length; i < len; i++) {
      const y = arr[i];
      this.scanlineHeap.push(y);
    }
    arr.length = 0;
    this.useScanlineArray = false;
  }

  private insertScanline(y: number): void {
    if (this.useScanlineArray) {
      const arr = this.scanlineArr;
      for (let i = 0, len = arr.length; i < len; i++) {
        if (arr[i] === y) return;
      }
      arr.push(y);
      // Upgrade when scanline count grows beyond "small".
      // This keeps the small-case win while avoiding O(n) scans for large cases.
      if (arr.length > 64) this.upgradeScanlineStructureFromArray();
      return;
    }
    // duplicates are allowed here and popped together in popScanline
    this.scanlineHeap.push(y);
  }

  // Returns the next scanline Y value, or null if empty.
  // Avoids allocating a wrapper object on every call in the main sweep loop.
  // The next scanline is the larger of the next local minima's y (local minima
  // are sorted by descending y) and the top of the scanline list. A y taken
  // from a local minima isn't consumed here; it stays pending until
  // popLocalMinima, so insertLocalMinimaIntoAEL must run before the next pop.
  private popScanline(): number | null {
    const hasLocMin = this.hasLocMin;
    const locMinY = this.nextLocMinY;

    if (this.useScanlineArray) {
      const arr = this.scanlineArr;
      const len = arr.length;
      if (len === 0) return hasLocMin ? locMinY : null;
      let bestIdx = 0;
      let bestY = arr[0];
      for (let i = 1; i < len; i++) {
        const v = arr[i];
        if (v > bestY) {
          bestY = v;
          bestIdx = i;
        }
      }
      if (hasLocMin && locMinY > bestY) return locMinY;
      arr[bestIdx] = arr[len - 1];
      arr.pop();
      return bestY;
    }

    const top = this.scanlineHeap.peek();
    if (top === null) return hasLocMin ? locMinY : null;
    if (hasLocMin && locMinY > top) return locMinY;
    this.scanlineHeap.pop();
    while (this.scanlineHeap.peek() === top) this.scanlineHeap.pop(); // pop duplicates
    return top;
  }

  private hasLocMinAtY(y: number): boolean {
    return this.hasLocMin && this.nextLocMinY === y;
  }

  private popLocalMinima(): LocalMinima {
    const lm = this.minimaList[this.currentLocMin++];
    this.hasLocMin = this.currentLocMin < this.minimaList.length;
    this.nextLocMinY = this.hasLocMin ? this.minimaList[this.currentLocMin].vertex.pt.y : 0;
    return lm;
  }

  protected addPath(path: Path64, polytype: PathType, isOpen: boolean = false): void {
    const tmp: Paths64 = [path];
    this.addPaths(tmp, polytype, isOpen);
  }

  protected addPaths(paths: Paths64, polytype: PathType, isOpen: boolean = false): void {
    if (isOpen) this.hasOpenPaths = true;
    this.isSortedMinimaList = false;
    ClipperEngine.addPathsToVertexList(paths, polytype, isOpen, this.minimaList, this.vertexList);
  }

  protected addReuseableData(reuseableData: ReuseableDataContainer64): void {
    if (reuseableData['minimaList'].length === 0) return;
    // nb: reuseableData will continue to own the vertices, so it's important
    // that the reuseableData object isn't destroyed before the Clipper object
    // that's using the data.
    this.isSortedMinimaList = false;
    // TS: the sweep tells edges apart by their vertices, so a container attached again gets vertices of its own
    const copies = this.attachedData.has(reuseableData) ? ClipperBase.copyVertices(reuseableData['vertexList']) : null;
    this.attachedData.add(reuseableData);
    for (const lm of reuseableData['minimaList']) {
      const vertex = copies === null ? lm.vertex : copies.get(lm.vertex)!;
      this.minimaList.push(new LocalMinima(vertex, lm.polytype, lm.isOpen));
      if (lm.isOpen) this.hasOpenPaths = true;
    }
  }

  // Copies each ring of vertices, given by its head, and maps every vertex to its copy
  private static copyVertices(heads: Vertex[]): Map<Vertex, Vertex> {
    const copies = new Map<Vertex, Vertex>();
    for (const head of heads) {
      const headCopy = new Vertex(head.pt, head.flags, null);
      copies.set(head, headCopy);
      let prev = headCopy;
      for (let v = head.next!; v !== head; v = v.next!) {
        const copy = new Vertex(v.pt, v.flags, prev);
        copies.set(v, copy);
        prev.next = copy;
        prev = copy;
      }
      prev.next = headCopy;
      headCopy.prev = prev;
    }
    return copies;
  }

  private deleteFromAEL(ae: Active): void {
    const prev = ae.prevInAEL;
    const next = ae.nextInAEL;
    if (prev === null && next === null && (ae !== this.actives)) return; // already deleted
    if (prev !== null) {
      prev.nextInAEL = next;
    } else {
      this.actives = next;
    }
    if (next !== null) next.prevInAEL = prev;
    // delete ae;
  }

  public getBounds(): Rect64 {
    const bounds: Rect64 = {
      left: Number.MAX_SAFE_INTEGER,
      top: Number.MAX_SAFE_INTEGER,
      right: Number.MIN_SAFE_INTEGER,
      bottom: Number.MIN_SAFE_INTEGER
    };
    
    for (const t of this.vertexList) {
      let v = t;
      do {
        if (v.pt.x < bounds.left) bounds.left = v.pt.x;
        if (v.pt.x > bounds.right) bounds.right = v.pt.x;
        if (v.pt.y < bounds.top) bounds.top = v.pt.y;
        if (v.pt.y > bounds.bottom) bounds.bottom = v.pt.y;
        v = v.next!;
      } while (v !== t);
    }
    
    return Rect64Utils.isEmpty(bounds) ? { left: 0, top: 0, right: 0, bottom: 0 } : bounds;
  }

protected executeInternal(ct: ClipType, fillRule: FillRule): void {
  if (ct === ClipType.NoClip) {
    this.succeeded = true; // (C++ resets first, so NoClip succeeds)
    return;
  }
  this.zCallbackInternal = this.getZCallback();
  this.fillrule = fillRule;
  this.cliptype = ct;
  this.reset();
  
  let y = this.popScanline();
  if (y === null) return;
  
  while (this.succeeded) {
    this.insertLocalMinimaIntoAEL(y);
    let ae: Active | null;
    while ((ae = this.popHorz()) !== null) this.doHorizontal(ae);
    if (this.horzSegList.length > 0) {
      this.convertHorzSegsToJoins();
      this.horzSegList.length = 0;
    }
    this.currentBotY = y; // bottom of scanbeam
    const nextY = this.popScanline();
    if (nextY === null) break; // y new top of scanbeam
    y = nextY;
    this.doIntersections(y);
    this.doTopOfScanbeam(y);
    while ((ae = this.popHorz()) !== null) this.doHorizontal(ae);
  }
  if (this.succeeded) this.processHorzJoins();
}

  // Check separation at the first top the sweep reaches. Allow a common top.
  private static staysApart(r: Active, b: Active, side: number): boolean {
    if (r.top.x === b.top.x && r.top.y === b.top.y) return true;
    return b.top.y > r.top.y ?
      InternalClipper.crossProductSign(r.bot, r.top, b.top) === side :
      InternalClipper.crossProductSign(r.top, b.bot, b.top) === -side;
  }

  // Crossing a rounded tie can cut off a tip when a resident returns to the nearer bound's maximum. Among residents
  // the right bound would pass, trim a disjoint left prefix or right suffix. Shared starts keep their order.
  // Returns the resident the right bound must stop at, or null
  private trimTiedCrossings(left: Active, right: Active): Active | null {
    if (ClipperBase.isOpen(left) || ClipperBase.isHorizontal(left) || ClipperBase.isHorizontal(right)) return null;

    let first: Active | null = null;
    let last: Active = left;
    let side = 0;
    let paired = false;

    for (let r = left.nextInAEL; r !== null && this.isValidAelOrder(r, right); r = r.nextInAEL) {
      if (r.curX !== left.curX || r.joinWith !== JoinWith.None || ClipperBase.isOpen(r) ||
        ClipperBase.isHorizontal(r)) return null;

      if (side >= 0 && r.bot.x === left.bot.x && r.bot.y === left.bot.y) continue;

      const d = InternalClipper.crossProductSign(r.bot, r.top, left.bot);

      if (d === 0 || (side !== 0 && side !== d) || (d > 0 && r.prevInAEL !== last) ||
        !ClipperBase.staysApart(r, left, d) || !ClipperBase.staysApart(r, right, d)) return null;

      if (first === null) first = r;

      last = r;
      side = d;
      const b = d > 0 ? left : right;

      if (ClipperBase.isMaximaEdge(r) &&
        r.vertexTop === (ClipperBase.isMaximaEdge(b) ? b.vertexTop : ClipperBase.nextVertex(b))) paired = true;
    }

    if (!paired) return null;

    if (side < 0) return first;

    while (left.prevInAEL !== last) this.swapPositionsInAEL(left, left.nextInAEL!);

    return null;
  }

  private insertLocalMinimaIntoAEL(botY: number): void {
    // Add any local minima (if any) at BotY ...
    // NB horizontal local minima edges should contain locMin.vertex.prev
    let finger: Active | null = null;
    while (this.hasLocMinAtY(botY)) {
      const localMinima = this.popLocalMinima();
      let leftBound: Active | null;
      
      if ((localMinima.vertex.flags & VertexFlags.OpenStart) !== VertexFlags.None) {
        leftBound = null;
      } else {
        leftBound = new Active();
        // Avoid copying points (and avoid materializing z=0) for speed.
        leftBound.bot = localMinima.vertex.pt;
        leftBound.curX = localMinima.vertex.pt.x;
        leftBound.windDx = -1;
        leftBound.vertexTop = localMinima.vertex.prev;
        leftBound.top = localMinima.vertex.prev!.pt;
        leftBound.outrec = null;
        leftBound.localMin = localMinima;
        ClipperBase.setDx(leftBound);
      }

      let rightBound: Active | null;
      if ((localMinima.vertex.flags & VertexFlags.OpenEnd) !== VertexFlags.None) {
        rightBound = null;
      } else {
        rightBound = new Active();
        // Avoid copying points (and avoid materializing z=0) for speed.
        rightBound.bot = localMinima.vertex.pt;
        rightBound.curX = localMinima.vertex.pt.x;
        rightBound.windDx = 1;
        rightBound.vertexTop = localMinima.vertex.next; // i.e. ascending
        rightBound.top = localMinima.vertex.next!.pt;
        rightBound.outrec = null;
        rightBound.localMin = localMinima;
        ClipperBase.setDx(rightBound);
      }

      // Currently LeftB is just the descending bound and RightB is the ascending.
      // Now if the LeftB isn't on the left of RightB then we need swap them.
      if (leftBound !== null && rightBound !== null) {
        if (ClipperBase.isHorizontal(leftBound)) {
          if (ClipperBase.isHeadingRightHorz(leftBound)) {
            const tmp = leftBound;
            leftBound = rightBound;
            rightBound = tmp;
          }
        } else if (ClipperBase.isHorizontal(rightBound)) {
          if (ClipperBase.isHeadingLeftHorz(rightBound)) {
            const tmp = leftBound;
            leftBound = rightBound;
            rightBound = tmp;
          }
        } else if (leftBound.dx < rightBound.dx) {
          const tmp = leftBound;
          leftBound = rightBound;
          rightBound = tmp;
        }
      } else if (leftBound === null) {
        leftBound = rightBound;
        rightBound = null;
      }

      let contributing: boolean;
      leftBound!.isLeftBound = true;
      this.insertLeftEdge(leftBound!, finger);
      finger = leftBound;
      let stop: Active | null = null;

      if (rightBound !== null && leftBound!.nextInAEL !== null && leftBound!.nextInAEL.curX === leftBound!.curX) {
        stop = this.trimTiedCrossings(leftBound!, rightBound);
      }

      if (!this.hasOpenPaths) {
        // Closed-path-only fast path.
        this.setWindCountForClosedPathEdge(leftBound!);
        contributing = this.isContributingClosed(leftBound!);
      } else if (ClipperBase.isOpen(leftBound!)) {
        this.setWindCountForOpenPathEdge(leftBound!);
        contributing = this.isContributingOpen(leftBound!);
      } else {
        this.setWindCountForClosedPathEdge(leftBound!);
        contributing = this.isContributingClosed(leftBound!);
      }

      if (rightBound !== null) {
        rightBound.windCount = leftBound!.windCount;
        rightBound.windCount2 = leftBound!.windCount2;
        this.insertRightEdge(leftBound!, rightBound);

        if (contributing) {
          this.addLocalMinPoly(leftBound!, rightBound, leftBound!.bot, true);
          if (!ClipperBase.isHorizontal(leftBound!)) {
            this.checkJoinLeft(leftBound!, leftBound!.bot);
          }
        }

        while (rightBound.nextInAEL !== null && rightBound.nextInAEL !== stop &&
                this.isValidAelOrder(rightBound.nextInAEL, rightBound)) {
          this.intersectEdges(rightBound, rightBound.nextInAEL, rightBound.bot);
          this.swapPositionsInAEL(rightBound, rightBound.nextInAEL);
        }

        if (ClipperBase.isHorizontal(rightBound)) {
          this.pushHorz(rightBound);
        } else {
          this.checkJoinRight(rightBound, rightBound.bot);
          this.insertScanline(rightBound.top.y);
        }
      } else if (contributing && this.hasOpenPaths) {
        this.startOpenPath(leftBound!, leftBound!.bot);
      }

      if (ClipperBase.isHorizontal(leftBound!)) {
        this.pushHorz(leftBound!);
      } else {
        this.insertScanline(leftBound!.top.y);
      }
    }
  }

  private pushHorz(ae: Active): void {
    ae.nextInSEL = this.sel;
    this.sel = ae;
  }

  private popHorz(): Active | null {
    const ae = this.sel;
    if (ae === null) return null;
    this.sel = this.sel!.nextInSEL;
    return ae;
  }

  private doHorizontal(horz: Active): void {
    if (!this.hasOpenPaths) {
      this.doHorizontalClosed(horz);
      return;
    }

    const horzIsOpen = ClipperBase.isOpen(horz);
    const y = horz.bot.y;
    const hasZ = this.zCallbackInternal !== undefined;

    const vertexMax = horzIsOpen ?
      this.getCurrYMaximaVertexOpen(horz) :
      this.getCurrYMaximaVertex(horz);

    let isLeftToRight = this.resetHorzDirection(horz, vertexMax);
    let leftX2 = this.horzLeft;
    let rightX2 = this.horzRight;

    if (ClipperBase.isHotEdge(horz)) {
      const op = this.addOutPt(horz,
        horz.bot.z === undefined ? { x: horz.curX, y } : { x: horz.curX, y, z: horz.bot.z });
      this.addToHorzSegList(op);
    }

    while (true) {
      // loops through consec. horizontal edges (if open)
      let ae = isLeftToRight ? horz.nextInAEL : horz.prevInAEL;

      while (ae !== null) {
        if (ae.vertexTop === vertexMax) {
          // do this first!!
          if (ClipperBase.isHotEdge(horz) && this.isJoined(ae)) this.split(ae, ae.top);

          if (ClipperBase.isHotEdge(horz)) {
            while (horz.vertexTop !== vertexMax) {
              this.addOutPt(horz, horz.top);
              this.updateEdgeIntoAEL(horz);
            }
            if (isLeftToRight) {
              this.addLocalMaxPoly(horz, ae, horz.top);
            } else {
              this.addLocalMaxPoly(ae, horz, horz.top);
            }
          }
          this.deleteFromAEL(ae);
          this.deleteFromAEL(horz);
          return;
        }

        // if horzEdge is a maxima, keep going until we reach
        // its maxima pair, otherwise check for break conditions
        if (vertexMax !== horz.vertexTop || ClipperBase.isOpenEnd(horz)) {
          // otherwise stop when 'ae' is beyond the end of the horizontal line
          if ((isLeftToRight && ae.curX > rightX2) ||
              (!isLeftToRight && ae.curX < leftX2)) break;

          if (ae.curX === horz.top.x && !ClipperBase.isHorizontal(ae)) {
            const pt = ClipperBase.nextVertex(horz).pt;

            // to maximize the possibility of putting open edges into
            // solutions, we'll only break if it's past HorzEdge's end
            if (ClipperBase.isOpen(ae) && !ClipperBase.isSamePolyType(ae, horz) && !ClipperBase.isHotEdge(ae)) {
              if ((isLeftToRight && (ClipperBase.topX(ae, pt.y) > pt.x)) ||
                (!isLeftToRight && (ClipperBase.topX(ae, pt.y) < pt.x))) break;
            }
            // otherwise for edges at horzEdge's end, only stop when horzEdge's
            // outslope is greater than e's slope when heading right or when
            // horzEdge's outslope is less than e's slope when heading left.
            else if ((isLeftToRight && (ClipperBase.topX(ae, pt.y) >= pt.x)) ||
                (!isLeftToRight && (ClipperBase.topX(ae, pt.y) <= pt.x))) break;
          }
        }

        const pt = { x: ae.curX, y };
        if (hasZ) this.collectCrossingOps = true;

        if (isLeftToRight) {
          this.intersectEdges(horz, ae, pt);
          this.swapPositionsInAEL(horz, ae);
          this.checkJoinLeft(ae, pt);
          if (hasZ) this.setCrossingZ(horz, ae, pt);
          horz.curX = ae.curX;
          ae = horz.nextInAEL;
        } else {
          this.intersectEdges(ae, horz, pt);
          this.swapPositionsInAEL(ae, horz);
          this.checkJoinRight(ae, pt);
          if (hasZ) this.setCrossingZ(ae, horz, pt);
          horz.curX = ae.curX;
          ae = horz.prevInAEL;
        }

        if (ClipperBase.isHotEdge(horz)) {
          this.addToHorzSegList(this.getLastOp(horz));
        }
      }

      // check if we've finished looping
      // through consecutive horizontals
      if (horzIsOpen && ClipperBase.isOpenEnd(horz)) { // ie open at top
        if (ClipperBase.isHotEdge(horz)) {
          this.addOutPt(horz, horz.top);
          if (ClipperBase.isFront(horz)) {
            horz.outrec!.frontEdge = null;
          } else {
            horz.outrec!.backEdge = null;
          }
          horz.outrec = null;
        }
        this.deleteFromAEL(horz);
        return;
      }
      if (ClipperBase.nextVertex(horz).pt.y !== horz.top.y) {
        break;
      }

      //still more horizontals in bound to process ...
      if (ClipperBase.isHotEdge(horz)) {
        this.addOutPt(horz, horz.top);
      }

      this.updateEdgeIntoAEL(horz);

      isLeftToRight = this.resetHorzDirection(horz, vertexMax);
      leftX2 = this.horzLeft;
      rightX2 = this.horzRight;
    }

    if (ClipperBase.isHotEdge(horz)) {
      const op = this.addOutPt(horz, horz.top);
      this.addToHorzSegList(op);
    }

    this.updateEdgeIntoAEL(horz); // this is the end of an intermediate horiz.
  }

  // Closed-path-only horizontal processing (no open-path branching).
  private doHorizontalClosed(horz: Active): void {
    const y = horz.bot.y;
    const hasZ = this.zCallbackInternal !== undefined;
    const vertexMax = this.getCurrYMaximaVertex(horz);

    let isLeftToRight = this.resetHorzDirection(horz, vertexMax);
    let leftX2 = this.horzLeft;
    let rightX2 = this.horzRight;

    if (ClipperBase.isHotEdge(horz)) {
      const op = this.addOutPt(horz,
        horz.bot.z === undefined ? { x: horz.curX, y } : { x: horz.curX, y, z: horz.bot.z });
      this.addToHorzSegList(op);
    }

    while (true) {
      let ae = isLeftToRight ? horz.nextInAEL : horz.prevInAEL;

      while (ae !== null) {
        if (ae.vertexTop === vertexMax) {
          if (ClipperBase.isHotEdge(horz) && this.isJoined(ae)) this.split(ae, ae.top);

          if (ClipperBase.isHotEdge(horz)) {
            while (horz.vertexTop !== vertexMax) {
              this.addOutPt(horz, horz.top);
              this.updateEdgeIntoAEL(horz);
            }
            if (isLeftToRight) {
              this.addLocalMaxPoly(horz, ae, horz.top);
            } else {
              this.addLocalMaxPoly(ae, horz, horz.top);
            }
          }
          this.deleteFromAEL(ae);
          this.deleteFromAEL(horz);
          return;
        }

        // if horzEdge is a maxima, keep going until we reach its maxima pair,
        // otherwise check for break conditions
        if (vertexMax !== horz.vertexTop) {
          if ((isLeftToRight && ae.curX > rightX2) || (!isLeftToRight && ae.curX < leftX2)) break;

          if (ae.curX === horz.top.x && !ClipperBase.isHorizontal(ae)) {
            const nextPt = ClipperBase.nextVertex(horz).pt;
            const tx = ClipperBase.topX(ae, nextPt.y);
            if ((isLeftToRight && tx >= nextPt.x) || (!isLeftToRight && tx <= nextPt.x)) break;
          }
        }

        const pt = { x: ae.curX, y };
        if (hasZ) this.collectCrossingOps = true;

        if (isLeftToRight) {
          this.intersectEdges(horz, ae, pt);
          this.swapPositionsInAEL(horz, ae);
          this.checkJoinLeft(ae, pt);
          if (hasZ) this.setCrossingZ(horz, ae, pt);
          horz.curX = ae.curX;
          ae = horz.nextInAEL;
        } else {
          this.intersectEdges(ae, horz, pt);
          this.swapPositionsInAEL(ae, horz);
          this.checkJoinRight(ae, pt);
          if (hasZ) this.setCrossingZ(ae, horz, pt);
          horz.curX = ae.curX;
          ae = horz.prevInAEL;
        }

        if (ClipperBase.isHotEdge(horz)) {
          this.addToHorzSegList(this.getLastOp(horz));
        }
      }

      if (ClipperBase.nextVertex(horz).pt.y !== horz.top.y) {
        break;
      }

      // still more horizontals in bound to process ...
      if (ClipperBase.isHotEdge(horz)) {
        this.addOutPt(horz, horz.top);
      }

      this.updateEdgeIntoAEL(horz);

      isLeftToRight = this.resetHorzDirection(horz, vertexMax);
      leftX2 = this.horzLeft;
      rightX2 = this.horzRight;
    }

    if (ClipperBase.isHotEdge(horz)) {
      const op = this.addOutPt(horz, horz.top);
      this.addToHorzSegList(op);
    }

    this.updateEdgeIntoAEL(horz); // this is the end of an intermediate horiz.
  }

  private convertHorzSegsToJoins(): void {
    // compact valid segments to [0, k) so the sort below only orders those
    const list = this.horzSegList;
    let k = 0;
    for (let i = 0, len = list.length; i < len; i++) {
      const hs = list[i];
      if (this.updateHorzSegment(hs)) list[k++] = hs;
    }
    if (k < 2) return;
    list.length = k;

    this.horzSegList.sort(compareHorzSegments);

    // The segments after hs1 stay sorted by left end until a join moves an hs2's leftOp to another x. While they do,
    // once one starts at or past hs1's right end the rest do too
    let sorted = true;

    for (let i = 0; i < k - 1; i++) {
      const hs1 = this.horzSegList[i];
      // for each HorzSegment, find others that overlap
      for (let j = i + 1; j < k; j++) {
        const hs2 = this.horzSegList[j];
        if (hs2.leftOp!.pt.x >= hs1.rightOp!.pt.x) {
          if (sorted) break;
          continue;
        }
        if ((hs2.leftToRight === hs1.leftToRight) ||
          (hs2.rightOp!.pt.x <= hs1.leftOp!.pt.x)) continue;
        const hs2LeftX = hs2.leftOp!.pt.x;
        const currY = hs1.leftOp!.pt.y;
        if (hs1.leftToRight) {
          while (hs1.leftOp!.next!.pt.y === currY &&
            hs1.leftOp!.next!.pt.x <= hs2.leftOp!.pt.x)
            hs1.leftOp = hs1.leftOp!.next;
          while (hs2.leftOp!.prev.pt.y === currY &&
            hs2.leftOp!.prev.pt.x <= hs1.leftOp!.pt.x)
            hs2.leftOp = hs2.leftOp!.prev;
          const join = new HorzJoin(
            this.duplicateOp(hs1.leftOp!, true),
            this.duplicateOp(hs2.leftOp!, false));
          this.horzJoinList.push(join);
        } else {
          while (hs1.leftOp!.prev.pt.y === currY &&
            hs1.leftOp!.prev.pt.x <= hs2.leftOp!.pt.x)
            hs1.leftOp = hs1.leftOp!.prev;
          while (hs2.leftOp!.next!.pt.y === currY &&
            hs2.leftOp!.next!.pt.x <= hs1.leftOp!.pt.x)
            hs2.leftOp = hs2.leftOp!.next;
          const join = new HorzJoin(
            this.duplicateOp(hs2.leftOp!, true),
            this.duplicateOp(hs1.leftOp!, false));
          this.horzJoinList.push(join);
        }

        sorted = sorted && hs2.leftOp!.pt.x === hs2LeftX;
      }
    }
  }

  private updateHorzSegment(hs: HorzSegment): boolean {
    const op = hs.leftOp!;
    const outrec = this.getRealOutRec(op.outrec)!;
    const outrecHasEdges = outrec.frontEdge !== null;
    const currY = op.pt.y;
    let opP = op;
    let opN = op;
    
    if (outrecHasEdges) {
      const opA = outrec.pts!;
      const opZ = opA.next!;
      while (opP !== opZ && opP.prev.pt.y === currY)
        opP = opP.prev;
      while (opN !== opA && opN.next!.pt.y === currY)
        opN = opN.next!;
    } else {
      while (opP.prev !== opN && opP.prev.pt.y === currY)
        opP = opP.prev;
      while (opN.next !== opP && opN.next!.pt.y === currY)
        opN = opN.next!;
    }
    
    const result = this.setHorzSegHeadingForward(hs, opP, opN) && hs.leftOp!.horz === null;

    if (result) {
      hs.leftOp!.horz = hs;
    } else {
      hs.rightOp = null; // (for sorting)
    }
    return result;
  }

  private setHorzSegHeadingForward(hs: HorzSegment, opP: OutPt, opN: OutPt): boolean {
    if (opP.pt.x === opN.pt.x) return false;
    if (opP.pt.x < opN.pt.x) {
      hs.leftOp = opP;
      hs.rightOp = opN;
      hs.leftToRight = true;
    } else {
      hs.leftOp = opN;
      hs.rightOp = opP;
      hs.leftToRight = false;
    }
    return true;
  }

  protected duplicateOp(op: OutPt, insertAfter: boolean): OutPt {
    const result = new OutPt(op.pt, op.outrec);
    if (insertAfter) {
      result.next = op.next;
      result.next!.prev = result;
      result.prev = op;
      op.next = result;
    } else {
      result.prev = op.prev;
      result.prev.next = result;
      result.next = op;
      op.prev = result;
    }
    return result;
  }

  protected getRealOutRec(outRec: OutRec | null): OutRec | null {
    while (outRec !== null && outRec.pts === null) {
      outRec = outRec.owner;
    }
    return outRec;
  }

  private doIntersections(y: number): void {
    if (this.buildIntersectList(y)) {
      this.processIntersectList();
      this.disposeIntersectNodes();
    }
  }

  private doTopOfScanbeam(y: number): void {
    // When the preceding buildIntersectList found no inversions, every edge's
    // curX already equals topX(ae, y), so skip recomputing it (topX is pure in
    // ae.bot/ae.dx/y, none of which change below for edges not at their top).
    if (this.curXValidAtTop) {
      this.curXValidAtTop = false;
      // Only the edges ending at y change. Nothing below reorders the edges still to be visited, so visiting
      // them in their AEL order matches the walk further down.
      for (let ae = this.topEdges; ae !== null; ae = ae.nextAtTop) {
        // a maxima partner removed by an earlier doMaxima
        // TS: a removed edge keeps its links, so it is known by its neighbour no longer pointing back
        if (ae.prevInAEL !== null ? ae.prevInAEL.nextInAEL !== ae : this.actives !== ae) continue;
        if (ClipperBase.isMaximaEdge(ae)) this.doMaxima(ae);
        else this.doIntermediateVertex(ae);
      }
      return;
    }

    let ae = this.actives;
    while (ae !== null) {
      // NB 'ae' will never be horizontal here
      if (ae.top.y === y) {
        ae.curX = ae.top.x;
        if (ClipperBase.isMaximaEdge(ae)) {
          ae = this.doMaxima(ae); // TOP OF BOUND (MAXIMA)
          continue;
        } else {
          this.doIntermediateVertex(ae);
        }
      } else { // i.e. not the top of the edge
        ae.curX = ClipperBase.topX(ae, y);  // TopX already returns correctly rounded integer
      }

      ae = ae.nextInAEL;
    }
  }

  private doIntermediateVertex(ae: Active): void {
    if (ClipperBase.isHotEdge(ae)) this.addOutPt(ae, ae.top);
    this.updateEdgeIntoAEL(ae);
    if (ClipperBase.isHorizontal(ae)) {
      this.pushHorz(ae); // horizontals are processed later
    }
  }

  private processHorzJoins(): void {
    // A ring that splits off one piece after another leaves the long rest in or2New each time, then splits that again.
    // Bounds taken while relabelling the rest spare walking it for each of the piece's points
    let lastSplit: OutRec | null = null;

    for (const j of this.horzJoinList) {
      const or1 = this.getRealOutRec(j.op1!.outrec)!;
      const or2 = this.getRealOutRec(j.op2!.outrec)!;

      const op1b = j.op1!.next!;
      const op2b = j.op2!.prev;
      j.op1!.next = j.op2;
      j.op2!.prev = j.op1!;
      op1b.prev = op2b;
      op2b.next = op1b;

      if (or1 === or2) { // 'join' is really a split
        or1.isSweepRing = false;
        const or2New = this.newOutRec();
        or2New.hasRoundedPt = or1.hasRoundedPt;
        or2New.pts = op1b;
        let or2Bounds: Rect64 | null = null;
        if (this.usingPolytree && or1 === lastSplit) or2Bounds = this.fixOutRecPtsGetBounds(or2New);
        else this.fixOutRecPts(or2New);

        //if or1->pts has moved to or2 then update or1->pts!!
        if (or1.pts!.outrec === or2New) {
          or1.pts = j.op1;
          or1.pts!.outrec = or1;
        }

        if (this.usingPolytree) {
          if (this.path1InsidePath2(or1.pts!, or2New.pts!, undefined, null, or2Bounds)) {
            //swap or1's & or2's pts
            [or2New.pts, or1.pts] = [or1.pts, or2New.pts];
            this.fixOutRecPts(or1);
            this.fixOutRecPts(or2New);
            //or2 is now inside or1
            or2New.owner = or1;
          } else if (this.path1InsidePath2(or2New.pts!, or1.pts!)) {
            or2New.owner = or1;
          } else {
            or2New.owner = or1.owner;
          }

          if (or1.splits === null) or1.splits = [];
          or1.splits.push(or2New.idx);
          lastSplit = or2New;
        } else {
          or2New.owner = or1;
        }
      } else {
        if (!or2.isSweepRing || or1.isSweepOuter !== or2.isSweepOuter) or1.isSweepRing = false;
        // the sweep's side tests against or2 say nothing about or1, so a chain through or2 must stop
        or2.isSweepRing = false;
        or2.pts = null;
        if (or2.hasRoundedPt) or1.hasRoundedPt = true;
        if (this.usingPolytree) {
          this.setOwner(or2, or1);
          this.moveSplits(or2, or1);
        } else {
          or2.owner = or1;
        }
      }
    }
  }

  private fixOutRecPts(outrec: OutRec): void {
    let op = outrec.pts!;
    do {
      op.outrec = outrec;
      op = op.next!;
    } while (op !== outrec.pts);
  }

  private fixOutRecPtsGetBounds(outrec: OutRec): Rect64 {
    let op = outrec.pts!;
    let left = op.pt.x, top = op.pt.y, right = left, bottom = top;
    do {
      op.outrec = outrec;
      const x = op.pt.x, y = op.pt.y;
      if (x < left) left = x; else if (x > right) right = x;
      if (y < top) top = y; else if (y > bottom) bottom = y;
      op = op.next!;
    } while (op !== outrec.pts);
    return { left, top, right, bottom };
  }

  // 'owner' is given only during PolyTree nesting, when op2 is owner.pts and
  // the ring no longer changes, so its cleaned path can be kept on the owner.
  // 'index', when given, is the owner's StripeIndex and locates points in op2.
  // 'bounds', when given, is op2's bounds: a point outside them is outside op2, which
  // pointInOpPolygon finds only after walking all of it.
  protected path1InsidePath2(
    op1: OutPt, op2: OutPt, owner?: OutRec, index: StripeIndex | null = null, bounds: Rect64 | null = null
  ): boolean {
    // we need to make some accommodation for rounding errors
    // so we won't jump if the first vertex is found outside
    let pip = PointInPolygonResult.IsOn;
    let op = op1;
    do {
      const pt = op.pt;
      switch (index !== null ? index.pointInPolygon(pt)
        : bounds !== null && (pt.x < bounds.left || pt.x > bounds.right || pt.y < bounds.top || pt.y > bounds.bottom)
          ? PointInPolygonResult.IsOutside
          : this.pointInOpPolygon(pt, op2)) {
        case PointInPolygonResult.IsOutside:
          if (pip === PointInPolygonResult.IsOutside) return false;
          pip = PointInPolygonResult.IsOutside;
          break;
        case PointInPolygonResult.IsInside:
          if (pip === PointInPolygonResult.IsInside) return true;
          pip = PointInPolygonResult.IsInside;
          break;
        default:
          break;
      }
      op = op.next!;
    } while (op !== op1);
    // result is unclear, so try again using cleaned paths
    const clean2 = owner !== undefined ? this.ownerCleanPath(owner) : this.getCleanPath(op2);
    return InternalClipper.path2ContainsPath1(this.getCleanPath(op1), clean2); // (#973)
  }

  // Cleaning a large owner once per touching hole dominated PolyTree nesting.
  private ownerCleanPath(owner: OutRec): Path64 {
    let path = owner.cleanPath;
    if (path === null) {
      path = this.getCleanPath(owner.pts!);
      owner.cleanPath = path;
    }
    return path;
  }

  // path1InsidePath2 with a StripeIndex cached on the owner. Small owners are
  // located by brute force, so results match.
  protected path1InsideOwner(op1: OutPt, owner: OutRec): boolean {
    if (owner.path.length <= this.pipIndexThreshold) {
      return this.path1InsidePath2(op1, owner.pts!, owner);
    }

    let index = owner.pipIndex;
    if (index === null) {
      index = new StripeIndex();
      index.buildFromRing(owner.pts);
      owner.pipIndex = index;
    }

    // Empty means the index declined this ring (see StripeIndex.buildFromRing).
    return this.path1InsidePath2(op1, owner.pts!, owner, index.empty ? null : index);
  }

  private pointInOpPolygon(pt: Point64, op: OutPt): PointInPolygonResult {
    if (op === op.next || op.prev === op.next) {
      return PointInPolygonResult.IsOutside;
    }

    let op2 = op;
    do {
      if (op.pt.y !== pt.y) break;
      op = op.next!;
    } while (op !== op2);
    if (op.pt.y === pt.y) // not a proper polygon
      return PointInPolygonResult.IsOutside;

    // must be above or below to get here
    let isAbove = op.pt.y < pt.y;
    const startingAbove = isAbove;
    let val = 0;

    op2 = op.next!;
    while (op2 !== op) {
      if (isAbove) {
        while (op2 !== op && op2.pt.y < pt.y) op2 = op2.next!;
      } else {
        while (op2 !== op && op2.pt.y > pt.y) op2 = op2.next!;
      }
      if (op2 === op) break;

      // must have touched or crossed the pt.Y horizontal
      // and this must happen an even number of times

      if (op2.pt.y === pt.y) { // touching the horizontal
        if (op2.pt.x === pt.x || (op2.pt.y === op2.prev.pt.y &&
          (pt.x < op2.prev.pt.x) !== (pt.x < op2.pt.x)))
          return PointInPolygonResult.IsOn;
        op2 = op2.next!;
        if (op2 === op) break;
        continue;
      }

      if (op2.pt.x <= pt.x || op2.prev.pt.x <= pt.x) {
        if ((op2.prev.pt.x < pt.x && op2.pt.x < pt.x)) {
          val = 1 - val; // toggle val
        } else {
          const d = InternalClipper.crossProductSign(op2.prev.pt, op2.pt, pt);
          if (d === 0) return PointInPolygonResult.IsOn;
          if ((d < 0) === isAbove) val = 1 - val;
        }
      }
      isAbove = !isAbove;
      op2 = op2.next!;
    }

    if (isAbove === startingAbove) return val === 0 ? PointInPolygonResult.IsOutside : PointInPolygonResult.IsInside;
    {
      const d = InternalClipper.crossProductSign(op2.prev.pt, op2.pt, pt);
      if (d === 0) return PointInPolygonResult.IsOn;
      if ((d < 0) === isAbove) val = 1 - val;
    }

    return val === 0 ? PointInPolygonResult.IsOutside : PointInPolygonResult.IsInside;
  }

  private getCleanPath(op: OutPt): Path64 {
    const result: Path64 = [];
    let op2 = op;
    while (op2.next !== op &&
      ((op2.pt.x === op2.next!.pt.x && op2.pt.x === op2.prev.pt.x) ||
        (op2.pt.y === op2.next!.pt.y && op2.pt.y === op2.prev.pt.y))) op2 = op2.next!;
    result.push(op2.pt);
    let prevOp = op2;
    op2 = op2.next!;
    while (op2 !== op) {
      if ((op2.pt.x !== op2.next!.pt.x || op2.pt.x !== prevOp.pt.x) &&
        (op2.pt.y !== op2.next!.pt.y || op2.pt.y !== prevOp.pt.y)) {
        result.push(op2.pt);
        prevOp = op2;
      }
      op2 = op2.next!;
    }
    return result;
  }

  private moveSplits(fromOr: OutRec, toOr: OutRec): void {
    if (fromOr.splits === null) return;
    if (toOr.splits === null) toOr.splits = [];
    for (const i of fromOr.splits) {
      if (i !== toOr.idx) {
        toOr.splits.push(i);
      }
    }
    fromOr.splits = null;
  }

  private buildIntersectList(topY: number): boolean {
    if (this.actives?.nextInAEL === null) return false;

    // Calculate edge positions at the top of the current scanbeam, and from this
    // we will determine the intersections required to reach these new positions.
    // If the AEL is already sorted by the new curX values, no edges intersect
    // within this scanbeam, so the sort is skipped; every edge's curX is then
    // already correct for topY.
    if (!this.adjustCurrXAndFindSelWindows(topY)) {
      this.curXValidAtTop = true;
      return false;
    }

    // A stable bottom-up merge sort by curX finds the intersections, and only edges inside a window ever move.
    // Merge blocks stay aligned to the AEL head and windows are visited left to right, which keeps the full
    // sort's node order for intersections at the same point.
    const selLo = this.selLo, selHi = this.selHi, selFirst = this.selFirst, selOrder = this.selOrder;
    let windows = selLo.length;
    // TS: grown one slot at a time, since a write past the end would leave holes
    for (let n = selOrder.length, end = selHi[windows - 1]; n < end; n++) selOrder.push(selFirst[0]);
    for (let k = 0; k < windows; k++) {
      let ae = selFirst[k];
      for (let i = selLo[k], hi = selHi[k]; i < hi; i++, ae = ae.nextInAEL!) selOrder[i] = ae;
    }

    // TS: the block size is multiplied since a shift would wrap beyond 2^31
    for (let half = 1; windows > 0; half *= 2) {
      const block = half * 2;
      let kept = 0;
      for (let k = 0; k < windows; k++) {
        const lo = selLo[k], hi = selHi[k];
        let mid = Math.floor(lo / block) * block + half;
        if (mid <= lo) mid += block;
        for (; mid < hi; mid += block) {
          this.mergeSelRange(mid - half > lo ? mid - half : lo, mid, mid + half < hi ? mid + half : hi, topY);
        }
        if (Math.floor(lo / block) !== Math.floor((hi - 1) / block)) {
          selLo[kept] = lo;
          selHi[kept++] = hi;
        }
      }
      windows = kept;
    }

    return this.intersectList.length > 0;
  }

  // Merges the sorted ranges [lo, mid) and [mid, hi) of selOrder in place. An edge taken from the right range
  // intersects every edge it passes, nearest first.
  private mergeSelRange(lo: number, mid: number, hi: number, topY: number): void {
    const sel = this.selOrder;
    if (sel[mid - 1].curX <= sel[mid].curX) return;

    while (lo < mid && mid < hi) {
      const right = sel[mid];
      if (right.curX < sel[lo].curX) {
        for (let i = mid; i > lo; i--) {
          this.addNewIntersectNode(sel[i - 1], right, topY);
          sel[i] = sel[i - 1];
        }
        sel[lo] = right;
        mid++;
      }
      lo++;
    }
  }

  // e, at AEL position i, is left of maxX, the largest curX before it. Grows or starts the window that ends at e so
  // that it holds every earlier edge further right, merging the windows it reaches.
  private addToSelWindow(e: Active, i: number, maxX: number): void {
    const selLo = this.selLo, selHi = this.selHi, selMaxX = this.selMaxX, selFirst = this.selFirst;
    const x = e.curX;
    let lo = i;
    let first = e;

    for (;;) {
      const last = selLo.length - 1;
      const base = last < 0 ? 0 : selHi[last];
      for (let prev = first.prevInAEL; lo > base && prev!.curX > x; prev = prev!.prevInAEL) {
        first = prev!;
        lo--;
      }
      if (lo > base || last < 0 || selMaxX[last] <= x) break;
      lo = selLo[last];
      first = selFirst[last];
      selLo.pop();
      selHi.pop();
      selMaxX.pop();
      selFirst.pop();
    }

    selLo.push(lo);
    selHi.push(i + 1);
    selMaxX.push(maxX);
    selFirst.push(first);
  }

  private processIntersectList(): void {
    // We now have a list of intersections required so that edges will be
    // correctly positioned at the top of the scanbeam. However, it's important
    // that edge intersections are processed from the bottom up, but it's also
    // crucial that intersections only occur between adjacent edges.

    // First we do a quicksort so intersections proceed in a bottom up order ...
    this.intersectList.sort(compareIntersectNodes);

    // Now as we process these intersections, we must sometimes adjust the order
    // to ensure that intersecting edges are always adjacent ...
    const hasZ = this.zCallbackInternal !== undefined;
    for (let i = 0; i < this.intersectList.length; ++i) {
      if (!this.edgesAdjacentInAEL(this.intersectList[i])) {
        let j = i + 1;
        while (!this.edgesAdjacentInAEL(this.intersectList[j])) j++;
        // swap
        [this.intersectList[j], this.intersectList[i]] = [this.intersectList[i], this.intersectList[j]];
      }

      const node = this.intersectList[i];
      if (hasZ) this.collectCrossingOps = true;
      this.intersectEdges(node.edge1, node.edge2, node.pt);
      this.swapPositionsInAEL(node.edge1, node.edge2);

      node.edge1.curX = node.pt.x;
      node.edge2.curX = node.pt.x;
      this.checkJoinLeft(node.edge2, node.pt, true);
      this.checkJoinRight(node.edge1, node.pt, true);
      if (hasZ) this.setCrossingZ(node.edge1, node.edge2, node.pt);
    }
  }

  private edgesAdjacentInAEL(inode: IntersectNode): boolean {
    return (inode.edge1.nextInAEL === inode.edge2) || (inode.edge1.prevInAEL === inode.edge2);
  }

  // Returns true if the edges are out of order by curX at topY (i.e. at least one
  // intersection exists within this scanbeam).
  private adjustCurrXAndFindSelWindows(topY: number): boolean {
    this.selLo.length = 0;
    this.selHi.length = 0;
    this.selMaxX.length = 0;
    this.selFirst.length = 0;
    let ae = this.actives;
    let tail: Active | null = null;
    this.topEdges = null;
    let maxX = Number.NEGATIVE_INFINITY;
    let i = 0;
    while (ae !== null) {
      // it is safe to ignore 'joined' edges here because
      // if necessary they will be split in IntersectEdges()
      // Every edge spans the scanbeam, so this matches topX() with one test. A vertical
      // edge has a dx of zero and gets bot.x from the formula.
      let x: number;
      if (topY === ae.top.y) {
        x = ae.top.x;
        ae.nextAtTop = null;
        if (tail === null) this.topEdges = ae;
        else tail.nextAtTop = ae;
        tail = ae;
      } else {
        x = ae.bot.x + InternalClipper.roundToEven(ae.dx * (topY - ae.bot.y));
      }
      ae.curX = x;
      // NB don't update ae.curr.Y yet (see AddNewIntersectNode)
      if (x < maxX) this.addToSelWindow(ae, i, maxX);
      else maxX = x;
      ae = ae.nextInAEL;
      i++;
    }
    return this.selLo.length > 0;
  }

  private doMaxima(ae: Active): Active | null {
    const prevE = ae.prevInAEL;
    let nextE = ae.nextInAEL;

    if (ClipperBase.isOpenEnd(ae)) {
      if (ClipperBase.isHotEdge(ae)) this.addOutPt(ae, ae.top);
      if (ClipperBase.isHorizontal(ae)) return nextE;
      if (ClipperBase.isHotEdge(ae)) {
        if (ClipperBase.isFront(ae)) {
          ae.outrec!.frontEdge = null;
        } else {
          ae.outrec!.backEdge = null;
        }
        ae.outrec = null;
      }
      this.deleteFromAEL(ae);
      return nextE;
    }

    const maxPair = ClipperBase.getMaximaPair(ae);
    if (maxPair === null) return nextE; // eMaxPair is horizontal

    if (this.isJoined(ae)) this.split(ae, ae.top);
    if (this.isJoined(maxPair)) this.split(maxPair, maxPair.top);

    // only non-horizontal maxima here.
    // process any edges between maxima pair ...
    while (nextE !== maxPair) {
      this.intersectEdges(ae, nextE!, ae.top);
      this.swapPositionsInAEL(ae, nextE!);
      nextE = ae.nextInAEL;
    }

    if (ClipperBase.isOpen(ae)) {
      if (ClipperBase.isHotEdge(ae)) {
        this.addLocalMaxPoly(ae, maxPair, ae.top);
      }
      this.deleteFromAEL(maxPair);
      this.deleteFromAEL(ae);
      return (prevE !== null ? prevE.nextInAEL : this.actives);
    }

    // here ae.nextInAel == ENext == EMaxPair ...
    if (ClipperBase.isHotEdge(ae)) {
      this.addLocalMaxPoly(ae, maxPair, ae.top);
    }

    this.deleteFromAEL(ae);
    this.deleteFromAEL(maxPair);
    return (prevE !== null ? prevE.nextInAEL : this.actives);
  }

  private updateEdgeIntoAEL(ae: Active): void {
    // Avoid copying points (and avoid materializing z=0) for speed.
    ae.bot = ae.top;
    ae.vertexTop = ClipperBase.nextVertex(ae);
    ae.top = ae.vertexTop!.pt;
    ae.curX = ae.bot.x;
    ClipperBase.setDx(ae);

    if (this.isJoined(ae)) this.split(ae, ae.bot);

    if (ClipperBase.isHorizontal(ae)) {
      if (!this.hasOpenPaths) {
        // Closed-path-only fast path.
        this.trimHorz(ae, this.preserveCollinear);
      } else if (!ClipperBase.isOpen(ae)) {
        this.trimHorz(ae, this.preserveCollinear);
      }
      return;
    }
    this.insertScanline(ae.top.y);

    // rounded TopX values can hide a wrong order between edges leaving a shared
    // vertex, so restore their order here rather than crossing them further on
    const bot = ae.bot;
    let prev = ae.prevInAEL;
    while (prev !== null && prev.bot.x === bot.x && prev.bot.y === bot.y &&
      !ClipperBase.isHorizontal(prev) &&
      InternalClipper.crossProductSign(prev.top, bot, ae.top) > 0) {
      this.intersectEdges(prev, ae, bot);
      this.swapPositionsInAEL(prev, ae);
      prev = ae.prevInAEL;
    }

    let next = ae.nextInAEL;
    while (next !== null && next.bot.x === bot.x && next.bot.y === bot.y &&
      !ClipperBase.isHorizontal(next) &&
      InternalClipper.crossProductSign(next.top, bot, ae.top) < 0) {
      this.intersectEdges(ae, next, bot);
      this.swapPositionsInAEL(ae, next);
      next = ae.nextInAEL;
    }

    this.checkJoinLeft(ae, ae.bot);
    this.checkJoinRight(ae, ae.bot, true); // (#500)
  }

  private trimHorz(horzEdge: Active, preserveCollinear: boolean): void {
    let wasTrimmed = false;
    let pt = ClipperBase.nextVertex(horzEdge).pt;

    while (pt.y === horzEdge.top.y) {
      // always trim 180 deg. spikes (in closed paths)
      // but otherwise break if preserveCollinear = true
      if (preserveCollinear &&
      (pt.x < horzEdge.top.x) !== (horzEdge.bot.x < horzEdge.top.x)) {
        break;
      }

      horzEdge.vertexTop = ClipperBase.nextVertex(horzEdge);
      horzEdge.top = pt;
      wasTrimmed = true;
      if (ClipperBase.isMaximaVertex(horzEdge.vertexTop!)) break;
      pt = ClipperBase.nextVertex(horzEdge).pt;
    }
    if (wasTrimmed) ClipperBase.setDx(horzEdge); // +/-infinity
  }

  private addToHorzSegList(op: OutPt): void {
    if (op.outrec.isOpen) return;
    this.horzSegList.push(new HorzSegment(op));
  }

  private addNewIntersectNode(ae1: Active, ae2: Active, topY: number): void {
    let ip = InternalClipper.getLineIntersectPt(ae1.bot, ae1.top, ae2.bot, ae2.top);
    
    if (ip === null) {
      ip = { x: ae1.curX, y: topY }; // parallel edges
    }

    if (ip.y > this.currentBotY || ip.y < topY) {
      const absDx1 = Math.abs(ae1.dx);
      const absDx2 = Math.abs(ae2.dx);
      
      if (absDx1 > 100 || absDx2 > 100) {
        // move onto the flatter edge, using only its part inside the scanbeam since
        // near parallel edges can meet far beyond it
        const ae = (absDx1 > absDx2) ? ae1 : ae2;
        const botY = this.currentBotY;
        ip = InternalClipper.getClosestPtOnSegment(ip,
          { x: ClipperBase.topX(ae, botY), y: botY },
          { x: ClipperBase.topX(ae, topY), y: topY });
        // the projection is rounded in double, which can overshoot with huge coordinates
        if (ip.y < topY) ip.y = topY;
        else if (ip.y > botY) ip.y = botY;
      } else {
        if (ip.y < topY) ip.y = topY;
        else ip.y = this.currentBotY;
        if (absDx1 < absDx2) ip.x = ClipperBase.topX(ae1, ip.y);
        else ip.x = ClipperBase.topX(ae2, ip.y);
      }
    }
    
    const node = createIntersectNode(ip, ae1, ae2);
    this.intersectList.push(node);
  }

  private getCurrYMaximaVertexOpen(ae: Active): Vertex | null {
    let result = ae.vertexTop;
    if (ae.windDx > 0) {
      while (result!.next!.pt.y === result!.pt.y &&
        ((result!.flags & (VertexFlags.OpenEnd | VertexFlags.LocalMax)) === VertexFlags.None))
        result = result!.next;
    } else {
      while (result!.prev!.pt.y === result!.pt.y &&
        ((result!.flags & (VertexFlags.OpenEnd | VertexFlags.LocalMax)) === VertexFlags.None))
        result = result!.prev;
    }
    if (!ClipperBase.isMaximaVertex(result!)) result = null; // not a maxima
    return result;
  }

  private getCurrYMaximaVertex(ae: Active): Vertex | null {
    let result = ae.vertexTop;
    if (ae.windDx > 0) {
      while (result!.next!.pt.y === result!.pt.y) result = result!.next;
    } else {
      while (result!.prev!.pt.y === result!.pt.y) result = result!.prev;
    }
    if (!ClipperBase.isMaximaVertex(result!)) result = null; // not a maxima
    return result;
  }

  // Returns the sweep direction and writes the horizontal's X bounds to
  // horzLeft/horzRight (the C# 'out' parameters), avoiding a result object
  // allocation per call.
  private resetHorzDirection(horz: Active, vertexMax: Vertex | null): boolean {
    if (horz.bot.x === horz.top.x) {
      // the horizontal edge is going nowhere ...
      this.horzLeft = horz.curX;
      this.horzRight = horz.curX;
      let ae = horz.nextInAEL;
      while (ae !== null && ae.vertexTop !== vertexMax)
        ae = ae.nextInAEL;
      return ae !== null;
    }

    if (horz.curX < horz.top.x) {
      this.horzLeft = horz.curX;
      this.horzRight = horz.top.x;
      return true;
    } else {
      this.horzLeft = horz.top.x;
      this.horzRight = horz.curX;
      return false;
    }
  }

  private getLastOp(hotEdge: Active): OutPt {
    const outrec = hotEdge.outrec!;
    return (hotEdge === outrec.frontEdge) ?
      outrec.pts! : outrec.pts!.next!;
  }

  // C++ always starts the search from the first edge: joined edges are kept together even out of curX order, so a
  // later starting point can skip the right place.
  // TS: finger is the left bound inserted just before ae at the same y. The scan resumes there when it and its
  // predecessor lie strictly left of ae, since only a skipped join partner can precede the finger with a larger curX
  private insertLeftEdge(ae: Active, finger: Active | null): void {
    if (this.actives === null) {
      ae.prevInAEL = null;
      ae.nextInAEL = null;
      this.actives = ae;
    } else if (!this.isValidAelOrder(this.actives, ae)) {
      ae.prevInAEL = null;
      ae.nextInAEL = this.actives;
      this.actives.prevInAEL = ae;
      this.actives = ae;
    } else {
      let ae2 = this.actives;
      if (finger !== null && finger.curX < ae.curX &&
        (finger.prevInAEL === null || finger.prevInAEL.curX < ae.curX)) ae2 = finger;
      while (ae2.nextInAEL !== null && this.isValidAelOrder(ae2.nextInAEL, ae)) {
        ae2 = ae2.nextInAEL;
      }
      //don't separate joined edges
      if (ae2.joinWith === JoinWith.Right) ae2 = ae2.nextInAEL!;
      ae.nextInAEL = ae2.nextInAEL;
      if (ae2.nextInAEL !== null) ae2.nextInAEL.prevInAEL = ae;
      ae.prevInAEL = ae2;
      ae2.nextInAEL = ae;
    }
  }

  private insertRightEdge(ae1: Active, ae2: Active): void {
    ae2.nextInAEL = ae1.nextInAEL;
    if (ae1.nextInAEL !== null) ae1.nextInAEL.prevInAEL = ae2;
    ae2.prevInAEL = ae1;
    ae1.nextInAEL = ae2;
  }

  private setWindCountForOpenPathEdge(ae: Active): void {
    let ae2 = this.actives;
    if (this.fillrule === FillRule.EvenOdd) {
      let cnt1 = 0, cnt2 = 0;
      while (ae2 !== ae) {
        if (ClipperBase.getPolyType(ae2!) === PathType.Clip) {
          cnt2++;
        } else if (!ClipperBase.isOpen(ae2!)) {
          cnt1++;
        }
        ae2 = ae2!.nextInAEL;
      }

      ae.windCount = (ClipperBase.isOdd(cnt1) ? 1 : 0);
      ae.windCount2 = (ClipperBase.isOdd(cnt2) ? 1 : 0);
    } else {
      while (ae2 !== ae) {
        if (ClipperBase.getPolyType(ae2!) === PathType.Clip) {
          ae.windCount2 += ae2!.windDx;
        } else if (!ClipperBase.isOpen(ae2!)) {
          ae.windCount += ae2!.windDx;
        }
        ae2 = ae2!.nextInAEL;
      }
    }
  }

  private setWindCountForClosedPathEdge(ae: Active): void {
    // Wind counts refer to polygon regions not edges, so here an edge's WindCnt
    // indicates the higher of the wind counts for the two regions touching the
    // edge. (nb: Adjacent regions can only ever have their wind counts differ by
    // one. Also, open paths have no meaningful wind directions or counts.)

    let ae2 = ae.prevInAEL;
    // find the nearest closed path edge of the same PolyType in AEL (heading left)
    const pt = ClipperBase.getPolyType(ae);

    // Closed-path-only fast path (no open edges in the AEL)
    if (!this.hasOpenPaths) {
      while (ae2 !== null && ClipperBase.getPolyType(ae2) !== pt) ae2 = ae2.prevInAEL;

      if (ae2 === null) {
        ae.windCount = ae.windDx;
        ae2 = this.actives;
      } else if (this.fillrule === FillRule.EvenOdd) {
        ae.windCount = ae.windDx;
        ae.windCount2 = ae2.windCount2;
        ae2 = ae2.nextInAEL;
      } else {
        // NonZero, positive, or negative filling here ...
        if (ae2.windCount * ae2.windDx < 0) {
          if (Math.abs(ae2.windCount) > 1) {
            if (ae2.windDx * ae.windDx < 0) {
              ae.windCount = ae2.windCount;
            } else {
              ae.windCount = ae2.windCount + ae.windDx;
            }
          } else {
            ae.windCount = ae.windDx;
          }
        } else {
          if (ae2.windDx * ae.windDx < 0) {
            ae.windCount = ae2.windCount;
          } else {
            ae.windCount = ae2.windCount + ae.windDx;
          }
        }

        ae.windCount2 = ae2.windCount2;
        ae2 = ae2.nextInAEL; // i.e. get ready to calc WindCnt2
      }

      // update windCount2 ...
      if (this.fillrule === FillRule.EvenOdd) {
        while (ae2 !== ae) {
          if (ClipperBase.getPolyType(ae2!) !== pt) {
            ae.windCount2 = (ae.windCount2 === 0 ? 1 : 0);
          }
          ae2 = ae2!.nextInAEL;
        }
      } else {
        while (ae2 !== ae) {
          if (ClipperBase.getPolyType(ae2!) !== pt) {
            ae.windCount2 += ae2!.windDx;
          }
          ae2 = ae2!.nextInAEL;
        }
      }
      return;
    }

    while (ae2 !== null && (ClipperBase.getPolyType(ae2) !== pt || ClipperBase.isOpen(ae2))) ae2 = ae2.prevInAEL;

    if (ae2 === null) {
      ae.windCount = ae.windDx;
      ae2 = this.actives;
    } else if (this.fillrule === FillRule.EvenOdd) {
      ae.windCount = ae.windDx;
      ae.windCount2 = ae2.windCount2;
      ae2 = ae2.nextInAEL;
    } else {
      // NonZero, positive, or negative filling here ...
      // when e2's WindCnt is in the SAME direction as its WindDx,
      // then polygon will fill on the right of 'e2' (and 'e' will be inside)
      // nb: neither e2.WindCnt nor e2.WindDx should ever be 0.
      if (ae2.windCount * ae2.windDx < 0) {
        // opposite directions so 'ae' is outside 'ae2' ...
        if (Math.abs(ae2.windCount) > 1) {
          // outside prev poly but still inside another.
          if (ae2.windDx * ae.windDx < 0) {
            // reversing direction so use the same WC
            ae.windCount = ae2.windCount;
          } else {
            // otherwise keep 'reducing' the WC by 1 (i.e. towards 0) ...
            ae.windCount = ae2.windCount + ae.windDx;
          }
        } else {
          // now outside all polys of same polytype so set own WC ...
          ae.windCount = (ClipperBase.isOpen(ae) ? 1 : ae.windDx);
        }
      } else {
        //'ae' must be inside 'ae2'
        if (ae2.windDx * ae.windDx < 0) {
          // reversing direction so use the same WC
          ae.windCount = ae2.windCount;
        } else {
          // otherwise keep 'increasing' the WC by 1 (i.e. away from 0) ...
          ae.windCount = ae2.windCount + ae.windDx;
        }
      }

      ae.windCount2 = ae2.windCount2;
      ae2 = ae2.nextInAEL; // i.e. get ready to calc WindCnt2
    }

    // update windCount2 ...
    if (this.fillrule === FillRule.EvenOdd) {
      while (ae2 !== ae) {
        if (ClipperBase.getPolyType(ae2!) !== pt && !ClipperBase.isOpen(ae2!)) {
          ae.windCount2 = (ae.windCount2 === 0 ? 1 : 0);
        }
        ae2 = ae2!.nextInAEL;
      }
    } else {
      while (ae2 !== ae) {
        if (ClipperBase.getPolyType(ae2!) !== pt && !ClipperBase.isOpen(ae2!)) {
          ae.windCount2 += ae2!.windDx;
        }
        ae2 = ae2!.nextInAEL;
      }
    }
  }

  private isContributingOpen(ae: Active): boolean {
    let isInClip: boolean, isInSubj: boolean;
    switch (this.fillrule) {
      case FillRule.Positive:
        isInSubj = ae.windCount > 0;
        isInClip = ae.windCount2 > 0;
        break;
      case FillRule.Negative:
        isInSubj = ae.windCount < 0;
        isInClip = ae.windCount2 < 0;
        break;
      default:
        isInSubj = ae.windCount !== 0;
        isInClip = ae.windCount2 !== 0;
        break;
    }

    switch (this.cliptype) {
      case ClipType.Intersection: return isInClip;
      case ClipType.Union: return !isInSubj && !isInClip;
      default: return !isInClip;
    }
  }

  private isContributingClosed(ae: Active): boolean {
    switch (this.fillrule) {
      case FillRule.Positive:
        if (ae.windCount !== 1) return false;
        break;
      case FillRule.Negative:
        if (ae.windCount !== -1) return false;
        break;
      case FillRule.NonZero:
        if (Math.abs(ae.windCount) !== 1) return false;
        break;
    }

    switch (this.cliptype) {
      case ClipType.Intersection:
        return this.fillrule === FillRule.Positive ? ae.windCount2 > 0 :
                this.fillrule === FillRule.Negative ? ae.windCount2 < 0 :
                ae.windCount2 !== 0;

      case ClipType.Union:
        return this.fillrule === FillRule.Positive ? ae.windCount2 <= 0 :
                this.fillrule === FillRule.Negative ? ae.windCount2 >= 0 :
                ae.windCount2 === 0;

      case ClipType.Difference: {
        const result = this.fillrule === FillRule.Positive ? (ae.windCount2 <= 0) :
                        this.fillrule === FillRule.Negative ? (ae.windCount2 >= 0) :
                        (ae.windCount2 === 0);
        return (ClipperBase.getPolyType(ae) === PathType.Subject) ? result : !result;
      }

      case ClipType.Xor:
        return true; // XOr is always contributing unless open

      default:
        return false;
    }
  }

private addLocalMinPoly(ae1: Active, ae2: Active, pt: Point64, isNew: boolean = false): OutPt {
  const outrec = this.newOutRec();
  ae1.outrec = outrec;
  ae2.outrec = outrec;

  if (ClipperBase.isOpen(ae1)) {
    outrec.owner = null;
    outrec.isOpen = true;
    if (ae1.windDx > 0) {
      this.setSides(outrec, ae1, ae2);
    } else {
      this.setSides(outrec, ae2, ae1);
    }
  } else {
    outrec.isOpen = false;
    const prevHotEdge = ClipperBase.getPrevHotEdge(ae1);
    // e.windDx is the winding direction of the **input** paths
    // and unrelated to the winding direction of output polygons.
    // Output orientation is determined by e.outrec.frontE which is
    // the ascending edge (see AddLocalMinPoly).
    if (prevHotEdge !== null) {
      if (this.usingPolytree) {
        this.setOwner(outrec, prevHotEdge.outrec!, true);
      }
      outrec.owner = prevHotEdge.outrec;
      if (this.outrecIsAscending(prevHotEdge) === isNew) {
        this.setSides(outrec, ae2, ae1);
      } else {
        this.setSides(outrec, ae1, ae2);
      }
    } else {
      outrec.owner = null;
      if (isNew) {
        this.setSides(outrec, ae1, ae2);
      } else {
        this.setSides(outrec, ae2, ae1);
      }
    }
  }

  const op = new OutPt(pt, outrec);
  outrec.pts = op;
  return op;
}

  private outrecIsAscending(hotEdge: Active): boolean {
    return hotEdge === hotEdge.outrec!.frontEdge;
  }

protected newOutRec(): OutRec {
  const result = new OutRec();
  result.idx = this.outrecList.length;
  this.outrecList.push(result);
  return result;
}

  private startOpenPath(ae: Active, pt: Point64): OutPt {
    const outrec = this.newOutRec();
    outrec.isOpen = true;
    if (ae.windDx > 0) {
      outrec.frontEdge = ae;
      outrec.backEdge = null;
    } else {
      outrec.frontEdge = null;
      outrec.backEdge = ae;
    }

    ae.outrec = outrec;
    const op = new OutPt(pt, outrec);
    outrec.pts = op;
    return op;
  }

  private checkJoinLeft(ae: Active, pt: Point64, checkCurrX: boolean = false): void {
    const prev = ae.prevInAEL;
    if (prev === null) return;
    if (!checkCurrX && ae.curX !== prev.curX) return;
    if (!ClipperBase.isHotEdge(ae) || !ClipperBase.isHotEdge(prev) ||
      ClipperBase.isHorizontal(ae) || ClipperBase.isHorizontal(prev) ||
      ClipperBase.isOpen(ae) || ClipperBase.isOpen(prev)) return;
    if ((pt.y < ae.top.y + 2 || pt.y < prev.top.y + 2) &&  // avoid trivial joins
      ((ae.bot.y > pt.y) || (prev.bot.y > pt.y))) return;  // (#490)

    if (checkCurrX) {
      if (this.perpendicDistFromLineSqrdGreaterThan(pt, prev.bot, prev.top, 1, 4)) return; // > 0.25
    }
    if (!InternalClipper.isCollinear(ae.top, pt, prev.top)) return;
    this.joinEdges(ae, prev, ae, pt);
  }

  // Joins left and right, neighbours in the AEL, at pt, for the join check on ae.
  // Kept out of the join checks so that they stay small enough to inline.
  private joinEdges(ae: Active, left: Active, right: Active, pt: Point64): void {
    // pt is exact at ae's own vertex, where a rounded x match can hide a gap between the edges
    const other = ae === left ? right : left;
    if (pt.x === ae.bot.x && pt.y === ae.bot.y &&
      !InternalClipper.isCollinear(other.bot, pt, other.top)) return;

    this.noteRoundedPt(left, right, pt);

    // when the region between the edges is filled, it ends at pt, and linking their ends without pt would cut it off
    if (left.outrec !== right.outrec && ClipperBase.isFront(left)) {
      const op = this.addOutPt(ae, pt);
      if (this.collectCrossingOps) this.crossingOps.push(op);
    }

    if (left.outrec!.idx === right.outrec!.idx) {
      const op = this.addLocalMaxPoly(left, right, pt);
      if (this.collectCrossingOps && op !== null) this.crossingOps.push(op);
    } else if (left.outrec!.idx < right.outrec!.idx) {
      this.joinOutrecPaths(left, right);
    } else {
      this.joinOutrecPaths(right, left);
    }
    left.joinWith = JoinWith.Right;
    right.joinWith = JoinWith.Left;
  }

  private checkJoinRight(ae: Active, pt: Point64, checkCurrX: boolean = false): void {
    const next = ae.nextInAEL;
    if (next === null) return;
    if (!checkCurrX && ae.curX !== next.curX) return;
    if (!ClipperBase.isHotEdge(ae) || !ClipperBase.isHotEdge(next) ||
      ClipperBase.isHorizontal(ae) || ClipperBase.isHorizontal(next) ||
      ClipperBase.isOpen(ae) || ClipperBase.isOpen(next)) return;
    if ((pt.y < ae.top.y + 2 || pt.y < next.top.y + 2) &&  // avoid trivial joins
      ((ae.bot.y > pt.y) || (next.bot.y > pt.y)))  return; // (#490)

    if (checkCurrX) {
      // nb: C++ tests 0.35 here and 0.25 in checkJoinLeft
      if (this.perpendicDistFromLineSqrdGreaterThan(pt, next.bot, next.top, 7, 20)) return; // > 0.35
    }
    if (!InternalClipper.isCollinear(ae.top, pt, next.top)) return;
    this.joinEdges(ae, ae, next, pt);
  }

  // true when the squared distance of pt from the line exceeds limitNum / limitDen
  private perpendicDistFromLineSqrdGreaterThan(
    pt: Point64, line1: Point64, line2: Point64, limitNum: number, limitDen: number
  ): boolean {
    const limit = limitNum / limitDen;
    const a = pt.x - line1.x;
    const b = pt.y - line1.y;
    const c = line2.x - line1.x;
    const d = line2.y - line1.y;
    if (c === 0 && d === 0) return false;
    // Fast path: keep within safe integer range
    const maxCoord = InternalClipper.maxCoordForSafeCrossSq;
    if (Math.abs(a) < maxCoord && Math.abs(b) < maxCoord &&
        Math.abs(c) < maxCoord && Math.abs(d) < maxCoord) {
      const cross = (a * d) - (c * b);
      return (cross * cross) / ((c * c) + (d * d)) > limit;
    }
    // TS: crossProduct is accurate to rounding, so doubles settle this unless the two
    // sides are within rounding error of each other
    const crossD = InternalClipper.crossProduct(line1, pt, line2);
    const crossSqD = crossD * crossD;
    const scaled = limit * ((c * c) + (d * d));
    if (crossSqD > scaled * 1.000000000001) return true;
    if (crossSqD < scaled * 0.999999999999) return false;
    // too close to call: use BigInt for precision
    if (Number.isSafeInteger(a) && Number.isSafeInteger(b) &&
        Number.isSafeInteger(c) && Number.isSafeInteger(d)) {
      const cross = (BigInt(a) * BigInt(d)) - (BigInt(c) * BigInt(b));
      const crossSq = cross * cross;
      const denom = (BigInt(c) * BigInt(c)) + (BigInt(d) * BigInt(d));
      return BigInt(limitDen) * crossSq > BigInt(limitNum) * denom;
    }
    // Fallback for non-integer coords
    const cross = (a * d) - (c * b);
    return (cross * cross) / ((c * c) + (d * d)) > limit;
  }


  private intersectEdges(ae1: Active, ae2: Active, pt: Point64): void {
    let resultOp: OutPt | null;
    // MANAGE OPEN PATH INTERSECTIONS SEPARATELY ...
    if (this.hasOpenPaths && (ClipperBase.isOpen(ae1) || ClipperBase.isOpen(ae2))) {
      if (ClipperBase.isOpen(ae1) && ClipperBase.isOpen(ae2)) return;
      // the following line avoids duplicating quite a bit of code
      if (ClipperBase.isOpen(ae2)) {
        const tmp = ae1;
        ae1 = ae2;
        ae2 = tmp;
      }
      if (this.isJoined(ae2)) this.split(ae2, pt); // needed for safety

      if (this.cliptype === ClipType.Union) {
        if (!ClipperBase.isHotEdge(ae2)) return;
      } else if (ae2.localMin!.polytype === PathType.Subject) return;

      switch (this.fillrule) {
        case FillRule.Positive:
          if (ae2.windCount !== 1) return;
          break;
        case FillRule.Negative:
          if (ae2.windCount !== -1) return;
          break;
        default:
          if (Math.abs(ae2.windCount) !== 1) return;
          break;
      }

      // toggle contribution ...
      if (ClipperBase.isHotEdge(ae1)) {
        resultOp = this.addOutPt(ae1, pt);
        this.setZ(ae1, ae2, resultOp);
        if (ClipperBase.isFront(ae1)) {
          ae1.outrec!.frontEdge = null;
        } else {
          ae1.outrec!.backEdge = null;
        }
        ae1.outrec = null;
      }

      // horizontal edges can pass under open paths at a LocMins
      else if (pt.x === ae1.localMin!.vertex.pt.x && pt.y === ae1.localMin!.vertex.pt.y &&
        !ClipperBase.isOpenEndVertex(ae1.localMin!.vertex)) {
        // find the other side of the LocMin and
        // if it's 'hot' join up with it ...
        const ae3 = this.findEdgeWithMatchingLocMin(ae1);
        if (ae3 !== null && ClipperBase.isHotEdge(ae3)) {
          ae1.outrec = ae3.outrec;
          if (ae1.windDx > 0) {
            this.setSides(ae3.outrec!, ae1, ae3);
          } else {
            this.setSides(ae3.outrec!, ae3, ae1);
          }
          return;
        }

        resultOp = this.startOpenPath(ae1, pt);
      } else {
        resultOp = this.startOpenPath(ae1, pt);
      }
      this.setZ(ae1, ae2, resultOp);
      return;
    }

    // MANAGING CLOSED PATHS FROM HERE ON
    if (this.isJoined(ae1)) this.split(ae1, pt);
    if (this.isJoined(ae2)) this.split(ae2, pt);

    // UPDATE WINDING COUNTS...
    let oldE1WindCount: number, oldE2WindCount: number;
    if (ae1.localMin!.polytype === ae2.localMin!.polytype) {
      if (this.fillrule === FillRule.EvenOdd) {
        oldE1WindCount = ae1.windCount;
        ae1.windCount = ae2.windCount;
        ae2.windCount = oldE1WindCount;
      } else {
        if (ae1.windCount + ae2.windDx === 0) {
          ae1.windCount = -ae1.windCount;
        } else {
          ae1.windCount += ae2.windDx;
        }
        if (ae2.windCount - ae1.windDx === 0) {
          ae2.windCount = -ae2.windCount;
        } else {
          ae2.windCount -= ae1.windDx;
        }
      }
    } else {
      if (this.fillrule !== FillRule.EvenOdd) {
        ae1.windCount2 += ae2.windDx;
      } else {
        ae1.windCount2 = (ae1.windCount2 === 0 ? 1 : 0);
      }
      if (this.fillrule !== FillRule.EvenOdd) {
        ae2.windCount2 -= ae1.windDx;
      } else {
        ae2.windCount2 = (ae2.windCount2 === 0 ? 1 : 0);
      }
    }

    switch (this.fillrule) {
      case FillRule.Positive:
        oldE1WindCount = ae1.windCount;
        oldE2WindCount = ae2.windCount;
        break;
      case FillRule.Negative:
        oldE1WindCount = -ae1.windCount;
        oldE2WindCount = -ae2.windCount;
        break;
      default:
        oldE1WindCount = Math.abs(ae1.windCount);
        oldE2WindCount = Math.abs(ae2.windCount);
        break;
    }

    const e1WindCountIs0or1 = oldE1WindCount === 0 || oldE1WindCount === 1;
    const e2WindCountIs0or1 = oldE2WindCount === 0 || oldE2WindCount === 1;

    if ((!ClipperBase.isHotEdge(ae1) && !e1WindCountIs0or1) || 
      (!ClipperBase.isHotEdge(ae2) && !e2WindCountIs0or1)) return;

    // NOW PROCESS THE INTERSECTION ...

    // the edges' rings all take pt, and so does a ring started below
    this.noteRoundedPt(ae1, ae2, pt);

    // if both edges are 'hot' ...
    if (ClipperBase.isHotEdge(ae1) && ClipperBase.isHotEdge(ae2)) {
      if ((oldE1WindCount !== 0 && oldE1WindCount !== 1) || (oldE2WindCount !== 0 && oldE2WindCount !== 1) ||
          (ae1.localMin!.polytype !== ae2.localMin!.polytype && this.cliptype !== ClipType.Xor)) {
        resultOp = this.addLocalMaxPoly(ae1, ae2, pt);
        if (resultOp) this.setZ(ae1, ae2, resultOp);
      } else if (ClipperBase.isFront(ae1) || (ae1.outrec === ae2.outrec)) {
        // this 'else if' condition isn't strictly needed but
        // it's sensible to split polygons that only touch at
        // a common vertex (not at common edges).
        resultOp = this.addLocalMaxPoly(ae1, ae2, pt);
        if (resultOp) this.setZ(ae1, ae2, resultOp);
        const op2 = this.addLocalMinPoly(ae1, ae2, pt);
        this.noteRoundedPt(ae1, ae2, pt);
        this.setZ(ae1, ae2, op2);
      } else {
        // can't treat as maxima & minima
        resultOp = this.addOutPt(ae1, pt);
        this.setZ(ae1, ae2, resultOp);
        const op2 = this.addOutPt(ae2, pt);
        this.setZ(ae1, ae2, op2);
        this.swapOutrecs(ae1, ae2);
      }
    }

    // if one or other edge is 'hot' ...
    else if (ClipperBase.isHotEdge(ae1)) {
      resultOp = this.addOutPt(ae1, pt);
      this.setZ(ae1, ae2, resultOp);
      this.swapOutrecs(ae1, ae2);
    } else if (ClipperBase.isHotEdge(ae2)) {
      resultOp = this.addOutPt(ae2, pt);
      this.setZ(ae1, ae2, resultOp);
      this.swapOutrecs(ae1, ae2);
    }

    // neither edge is 'hot'
    else {
      let e1Wc2: number, e2Wc2: number;
      switch (this.fillrule) {
        case FillRule.Positive:
          e1Wc2 = ae1.windCount2;
          e2Wc2 = ae2.windCount2;
          break;
        case FillRule.Negative:
          e1Wc2 = -ae1.windCount2;
          e2Wc2 = -ae2.windCount2;
          break;
        default:
          e1Wc2 = Math.abs(ae1.windCount2);
          e2Wc2 = Math.abs(ae2.windCount2);
          break;
      }

      if (!ClipperBase.isSamePolyType(ae1, ae2)) {
        resultOp = this.addLocalMinPoly(ae1, ae2, pt);
        this.setZ(ae1, ae2, resultOp);
      } else if (oldE1WindCount === 1 && oldE2WindCount === 1) {
        resultOp = null; 
        switch (this.cliptype) {
          case ClipType.Union:
            // (C++ form; the two wind counts are those of adjacent edges of one type)
            if (!(e1Wc2 <= 0 && e2Wc2 <= 0)) return;
            resultOp = this.addLocalMinPoly(ae1, ae2, pt);
            break;

          case ClipType.Difference:
            if (((ClipperBase.getPolyType(ae1) === PathType.Clip) && (e1Wc2 > 0) && (e2Wc2 > 0)) ||
                ((ClipperBase.getPolyType(ae1) === PathType.Subject) && (e1Wc2 <= 0) && (e2Wc2 <= 0))) {
              resultOp = this.addLocalMinPoly(ae1, ae2, pt);
            }
            break;

          case ClipType.Xor:
            resultOp = this.addLocalMinPoly(ae1, ae2, pt);
            break;

          default: // ClipType.Intersection:
            if (e1Wc2 <= 0 || e2Wc2 <= 0) return;
            resultOp = this.addLocalMinPoly(ae1, ae2, pt);
            break;
        }
        if (resultOp) this.setZ(ae1, ae2, resultOp);
      }

      this.noteRoundedPt(ae1, ae2, pt);
    }
  }

  // TS: marks the two edges' rings when pt, which they take as a point of both edges, isn't exactly on both.
  // Called wherever a ring takes a point other than its edge's own vertex
  private noteRoundedPt(ae1: Active, ae2: Active, pt: Point64): void {
    const or1 = ae1.outrec;
    const or2 = ae2.outrec;
    if ((or1 === null || or1.hasRoundedPt) && (or2 === null || or2.hasRoundedPt)) return;
    if (InternalClipper.isCollinear(ae1.bot, pt, ae1.top) && InternalClipper.isCollinear(ae2.bot, pt, ae2.top)) return;
    if (or1 !== null) or1.hasRoundedPt = true;
    if (or2 !== null) or2.hasRoundedPt = true;
  }

  private swapPositionsInAEL(ae1: Active, ae2: Active): void {
    // preconditon: ae1 must be immediately to the left of ae2
    const next = ae2.nextInAEL;
    if (next !== null) next.prevInAEL = ae1;
    const prev = ae1.prevInAEL;
    if (prev !== null) prev.nextInAEL = ae2;
    ae2.prevInAEL = prev;
    ae2.nextInAEL = ae1;
    ae1.prevInAEL = ae2;
    ae1.nextInAEL = next;
    if (ae2.prevInAEL === null) this.actives = ae2;
  }

  private isValidAelOrder(resident: Active, newcomer: Active): boolean {
    if (newcomer.curX !== resident.curX) {
      return newcomer.curX > resident.curX;
    }

    // get the turning direction  a1.top, a2.bot, a2.top
    const d = InternalClipper.crossProductSign(resident.top, newcomer.bot, newcomer.top);
    if (d !== 0) return d < 0;

    // the resident's top is on the newcomer's line, so the resident stays on its bot's side of that line, and that
    // side gives their order where the rounded curX hides it
    const d2 = InternalClipper.crossProductSign(resident.bot, newcomer.bot, newcomer.top);
    if (d2 !== 0) return d2 < 0;

    // edges must be collinear to get here

    // for starting open paths, place them according to
    // the direction they're about to turn
    if (!ClipperBase.isMaximaEdge(resident) && (resident.top.y > newcomer.top.y)) {
      return InternalClipper.crossProductSign(newcomer.bot,
        resident.top, ClipperBase.nextVertex(resident).pt) <= 0;
    }

    if (!ClipperBase.isMaximaEdge(newcomer) && (newcomer.top.y > resident.top.y)) {
      return InternalClipper.crossProductSign(newcomer.bot,
        newcomer.top, ClipperBase.nextVertex(newcomer).pt) >= 0;
    }

    const y = newcomer.bot.y;
    const newcomerIsLeft = newcomer.isLeftBound;

    if (resident.bot.y !== y || resident.localMin!.vertex.pt.y !== y) {
      return newcomer.isLeftBound;
    }
    // resident must also have just been inserted
    if (resident.isLeftBound !== newcomerIsLeft) {
      return newcomerIsLeft;
    }
    if (InternalClipper.isCollinear(ClipperBase.prevPrevVertex(resident).pt,
          resident.bot, resident.top)) return true;
    // compare turning direction of the alternate bound
    return (InternalClipper.crossProductSign(ClipperBase.prevPrevVertex(resident).pt,
      newcomer.bot, ClipperBase.prevPrevVertex(newcomer).pt) > 0) === newcomerIsLeft;
  }

  private isJoined(e: Active): boolean {
    return e.joinWith !== JoinWith.None;
  }

  private split(e: Active, currPt: Point64): void {
    let op: OutPt;
    if (e.joinWith === JoinWith.Right) {
      e.joinWith = JoinWith.None;
      e.nextInAEL!.joinWith = JoinWith.None;
      op = this.addLocalMinPoly(e, e.nextInAEL!, currPt, true);
      this.noteRoundedPt(e, e.nextInAEL!, currPt);
    } else {
      e.joinWith = JoinWith.None;
      e.prevInAEL!.joinWith = JoinWith.None;
      op = this.addLocalMinPoly(e.prevInAEL!, e, currPt, true);
      this.noteRoundedPt(e.prevInAEL!, e, currPt);
    }
    if (this.collectCrossingOps) this.crossingOps.push(op);
  }

  private setSides(outrec: OutRec, startEdge: Active, endEdge: Active): void {
    outrec.frontEdge = startEdge;
    outrec.backEdge = endEdge;
  }

  private findEdgeWithMatchingLocMin(e: Active): Active | null {
    let result = e.nextInAEL;
    while (result !== null) {
      if (result.localMin?.equals(e.localMin)) return result;
      if (!ClipperBase.isHorizontal(result) && !(e.bot.x === result.bot.x && e.bot.y === result.bot.y)) result = null;
      else result = result.nextInAEL;
    }
    result = e.prevInAEL;
    while (result !== null) {
      if (result.localMin?.equals(e.localMin)) return result;
      if (!ClipperBase.isHorizontal(result) && !(e.bot.x === result.bot.x && e.bot.y === result.bot.y)) return null;
      result = result.prevInAEL;
    }
    return result;
  }

  private addOutPt(ae: Active, pt: Point64): OutPt {
    // Outrec.OutPts: a circular doubly-linked-list of POutPt where ...
    // opFront[.Prev]* ~~~> opBack & opBack == opFront.Next
    const outrec = ae.outrec!;
    const toFront = ClipperBase.isFront(ae);
    const opFront = outrec.pts!;
    const opBack = opFront.next!;

    if (toFront && pt.x === opFront.pt.x && pt.y === opFront.pt.y) {
      return opFront;
    } else if (!toFront && pt.x === opBack.pt.x && pt.y === opBack.pt.y) {
      return opBack;
    }

    const newOp = new OutPt(pt, outrec);
    opBack.prev = newOp;
    newOp.prev = opFront;
    newOp.next = opBack;
    opFront.next = newOp;
    if (toFront) outrec.pts = newOp;
    return newOp;
  }

private addLocalMaxPoly(ae1: Active, ae2: Active, pt: Point64): OutPt | null {
  if (this.isJoined(ae1)) this.split(ae1, pt);
  if (this.isJoined(ae2)) this.split(ae2, pt);

  if (ClipperBase.isFront(ae1) === ClipperBase.isFront(ae2)) {
    if (ClipperBase.isOpenEnd(ae1)) {
      this.swapFrontBackSides(ae1.outrec!);
    } else if (ClipperBase.isOpenEnd(ae2)) {
      this.swapFrontBackSides(ae2.outrec!);
    } else {
      this.succeeded = false;
      return null;
    }
  }

    const result = this.addOutPt(ae1, pt);
    if (ae1.outrec === ae2.outrec) {
      const outrec = ae1.outrec!;
      outrec.pts = result;

      if (this.usingPolytree) {
        const e = ClipperBase.getPrevHotEdge(ae1);
        outrec.isSweepRing = true;
        outrec.isSweepOuter = ClipperBase.isFront(ae1);
        if (e === null) {
          outrec.owner = null;
        } else {
          this.setOwner(outrec, e.outrec!);
        }
        // nb: outRec.owner here is likely NOT the real
        // owner but this will be fixed in DeepCheckOwner()
      }
      this.uncoupleOutRec(ae1);
    }
    // and to preserve the winding orientation of outrec ...
    else if (ClipperBase.isOpen(ae1)) {
      if (ae1.windDx < 0) {
        this.joinOutrecPaths(ae1, ae2);
      } else {
        this.joinOutrecPaths(ae2, ae1);
      }
    } else if (ae1.outrec!.idx < ae2.outrec!.idx) {
      this.joinOutrecPaths(ae1, ae2);
    } else {
      this.joinOutrecPaths(ae2, ae1);
    }
    return result;
  }

  private swapFrontBackSides(outrec: OutRec): void {
    // while this proc. is needed for open paths
    // it's almost never needed for closed paths
    const ae2 = outrec.frontEdge!;
    outrec.frontEdge = outrec.backEdge;
    outrec.backEdge = ae2;
    outrec.pts = outrec.pts!.next;
  }

private setOwner(outrec: OutRec, newOwner: OutRec, outrecIsNew: boolean = false): void {
  //precondition1: new_owner is never null
  while (newOwner.owner !== null && newOwner.owner.pts === null) {
    newOwner.owner = newOwner.owner.owner;
    newOwner.isSweepRing = false;
  }

  //make sure that outrec isn't an owner of newOwner
  let tmp: OutRec | null = newOwner;
  // no owner chain can reach a new outrec, so the climb, as long as the input nests deep, is skipped
  if (!outrecIsNew) {
    while (tmp !== null && tmp !== outrec) {
      tmp = tmp.owner;
    }
  }
  if (tmp === outrec) {
    newOwner.owner = outrec.owner;
    newOwner.isSweepRing = false;
  }
  outrec.owner = newOwner;
}

  private uncoupleOutRec(ae: Active): void {
    const outrec = ae.outrec;
    if (outrec === null) return;
    outrec.frontEdge!.outrec = null;
    outrec.backEdge!.outrec = null;
    outrec.frontEdge = null;
    outrec.backEdge = null;
  }

  private joinOutrecPaths(ae1: Active, ae2: Active): void {
    // join ae2 outrec path onto ae1 outrec path and then delete ae2 outrec path
    // pointers. (NB Only very rarely do the joining ends share the same coords.)
    const p1Start = ae1.outrec!.pts!;
    const p2Start = ae2.outrec!.pts!;
    const p1End = p1Start.next!;
    const p2End = p2Start.next!;
    if (ClipperBase.isFront(ae1)) {
      p2End.prev = p1Start;
      p1Start.next = p2End;
      p2Start.next = p1End;
      p1End.prev = p2Start;
      ae1.outrec!.pts = p2Start;
      // nb: if IsOpen(e1) then e1 & e2 must be a 'maximaPair'
      ae1.outrec!.frontEdge = ae2.outrec!.frontEdge;
      if (ae1.outrec!.frontEdge !== null) {
        ae1.outrec!.frontEdge!.outrec = ae1.outrec;
      }
    } else {
      p1End.prev = p2Start;
      p2Start.next = p1End;
      p1Start.next = p2End;
      p2End.prev = p1Start;

      ae1.outrec!.backEdge = ae2.outrec!.backEdge;
      if (ae1.outrec!.backEdge !== null) {
        ae1.outrec!.backEdge!.outrec = ae1.outrec;
      }
    }

    if (ae2.outrec!.hasRoundedPt) ae1.outrec!.hasRoundedPt = true;

    // after joining, the ae2.OutRec must contains no vertices ...
    ae2.outrec!.frontEdge = null;
    ae2.outrec!.backEdge = null;
    ae2.outrec!.pts = null;
    this.setOwner(ae2.outrec!, ae1.outrec!);
    ae2.outrec!.isJoined = !ae2.outrec!.isOpen;

    if (ClipperBase.isOpenEnd(ae1)) {
      ae2.outrec!.pts = ae1.outrec!.pts;
      ae1.outrec!.pts = null;
    }

    // and ae1 and ae2 are maxima and are about to be dropped from the Actives list.
    ae1.outrec = null;
    ae2.outrec = null;
  }

  private swapOutrecs(ae1: Active, ae2: Active): void {
    const or1 = ae1.outrec; // at least one edge has 
    const or2 = ae2.outrec; // an assigned outrec
    if (or1 === or2) {
      const ae = or1!.frontEdge;
      or1!.frontEdge = or1!.backEdge;
      or1!.backEdge = ae;
      return;
    }

    if (or1 !== null) {
      if (ae1 === or1.frontEdge) {
        or1.frontEdge = ae2;
      } else {
        or1.backEdge = ae2;
      }
    }

    if (or2 !== null) {
      if (ae2 === or2.frontEdge) {
        or2.frontEdge = ae1;
      } else {
        or2.backEdge = ae1;
      }
    }

    ae1.outrec = or2;
    ae2.outrec = or1;
  }

  private disposeIntersectNodes(): void {
    this.intersectList.length = 0;
  }

  private static ptsReallyClose(pt1: Point64, pt2: Point64): boolean {
    return (Math.abs(pt1.x - pt2.x) < 2) && (Math.abs(pt1.y - pt2.y) < 2);
  }

  private static isVerySmallTriangle(op: OutPt): boolean {
    return op.next!.next === op.prev &&
      (ClipperBase.ptsReallyClose(op.prev.pt, op.next!.pt) ||
        ClipperBase.ptsReallyClose(op.pt, op.next!.pt) ||
        ClipperBase.ptsReallyClose(op.pt, op.prev.pt));
  }

  // TS: cleanCollinear has already dropped the very small triangles that are leftovers of rounding
  protected static buildPath(op: OutPt | null, reverse: boolean, isOpen: boolean, path: Path64): boolean {
    if (op === null || op.next === op || (!isOpen && op.next === op.prev)) return false;
    path.length = 0;

    let lastPt: Point64;
    let op2: OutPt;
    
    if (reverse) {
      lastPt = op.pt;
      op2 = op.prev;
    } else {
      op = op.next!;
      lastPt = op.pt;
      op2 = op.next!;
    }
    path.push(lastPt);

    while (op2 !== op) {
      if (!(op2.pt.x === lastPt.x && op2.pt.y === lastPt.y)) {
        lastPt = op2.pt;
        path.push(lastPt);
      }
      if (reverse) {
        op2 = op2.prev;
      } else {
        op2 = op2.next!;
      }
    }

    return true;
  }

protected buildPaths(solutionClosed: Paths64, solutionOpen: Paths64): boolean {
  solutionClosed.length = 0;
  solutionOpen.length = 0;
  
  let i = 0;
  // outrecList.length is not static here because
  // CleanCollinear can indirectly add additional OutRec
  while (i < this.outrecList.length) {
    const outrec = this.outrecList[i++];
    if (outrec.pts === null) continue;

    const path: Path64 = [];
    if (outrec.isOpen) {
      if (ClipperBase.buildPath(outrec.pts, this.reverseSolution, true, path)) {
        solutionOpen.push(path);
      }
    } else {
      this.cleanCollinear(outrec);
      // closed paths should always return a Positive orientation
      // except when ReverseSolution == true
      if (ClipperBase.buildPath(outrec.pts, this.reverseSolution, false, path)) {
          solutionClosed.push(path);
        }
      }
    }
    return true;
  }

protected buildTree(polytree: PolyPathBase, solutionOpen: Paths64): void {
  polytree.clear();
  solutionOpen.length = 0;

  let i = 0;
  // outrecList.length is not static here because
  // checkBounds below can indirectly add additional
  // OutRec (via FixOutRecPts & CleanCollinear)
  while (i < this.outrecList.length) {
    const outrec = this.outrecList[i++];
    if (outrec.pts === null) continue;

    if (outrec.isOpen) {
        const openPath: Path64 = [];
        if (ClipperBase.buildPath(outrec.pts, this.reverseSolution, true, openPath)) {
          solutionOpen.push(openPath);
        }
        continue;
      }
      
      if (this.checkBounds(outrec)) {
        this.recursiveCheckOwners(outrec, polytree);
      }
    }
  }

  protected checkBounds(outrec: OutRec): boolean {
    if (outrec.pts === null) return false;
    if (!Rect64Utils.isEmpty(outrec.bounds)) return true;
    this.cleanCollinear(outrec);
    if (outrec.pts === null ||
      !ClipperBase.buildPath(outrec.pts, this.reverseSolution, false, outrec.path)) {
        return false;
    }
    outrec.bounds = InternalClipper.getBounds(outrec.path);
    return true;
  }

  protected recursiveCheckOwners(outrec: OutRec, polypath: PolyPathBase): void {
    // pre-condition: outrec will have valid bounds
    // post-condition: if a valid path, outrec will have a polypath

    if (outrec.polypath !== null || Rect64Utils.isEmpty(outrec.bounds)) return;

    this.climbOwners(outrec);
    const sweepOwner = this.climbSweepOwner;
    const chainEnd = this.climbChainEnd;
    const sweepChain = this.climbSweepChain;

    if (outrec.owner !== null && outrec.owner.polypath === null) this.placeOwners(outrec.owner, polypath);

    this.placeOutRec(outrec, sweepOwner, chainEnd, sweepChain, polypath);
  }

  private placeOwners(start: OutRec, polypath: PolyPathBase): void {
    // An owner is placed before the rings inside it, so the climbs of owners not yet placed come first, then their
    // placements from the outermost in. That chain is as long as the input nests deep, so it's kept in an array
    const owners: OutRec[] = [];
    const sweepOwners: (OutRec | null)[] = [];
    const chainEnds: (OutRec | null)[] = [];
    const sweepChains: boolean[] = [];

    for (let owner: OutRec | null = start;
      owner !== null && owner.polypath === null && !Rect64Utils.isEmpty(owner.bounds); owner = owner.owner) {
      this.climbOwners(owner);
      owners.push(owner);
      sweepOwners.push(this.climbSweepOwner);
      chainEnds.push(this.climbChainEnd);
      sweepChains.push(this.climbSweepChain);
    }

    for (let i = owners.length - 1; i >= 0; i--) {
      this.placeOutRec(owners[i], sweepOwners[i], chainEnds[i], sweepChains[i], polypath);
    }
  }

  // TS: the climb's results are left in these fields, where C++ returns a struct
  private climbSweepOwner: OutRec | null = null;
  private climbChainEnd: OutRec | null = null;
  private climbSweepChain: boolean = false;

  // a ring's owner search, whose results wait until its owner is in the tree
  private climbOwners(outrec: OutRec): void {
    let sweepOwner: OutRec | null = outrec.isSweepRing ? outrec.owner : null;
    while (sweepOwner !== null && sweepOwner.isJoined) sweepOwner = sweepOwner.owner;

    let sweepChain = outrec.isSweepRing;
    let chainEnd: OutRec | null = null;
    // a disposed split leads past its source to the source's owner, so the search skips that owner. Once the ring lies
    // in an owner's bounds but not inside it, the two may overlap by under a unit, and from there nothing is skipped
    let skipDisposed = true;

    while (outrec.owner !== null) {
      if (outrec.owner.splits !== null && this.checkSplitOwner(outrec, outrec.owner.splits,
        skipDisposed ? this.getRealOutRec(outrec.owner.owner) : null)) break;
      if (outrec.owner.pts !== null && this.checkBounds(outrec.owner) &&
        // Fast reject: a container must contain the child's bounds.
        this.containsRect(outrec.owner.bounds, outrec.bounds)) {
        if (this.path1InsideOwner(outrec.pts!, outrec.owner)) {
          chainEnd = outrec.owner;
          break;
        }
        skipDisposed = false;
      }
      sweepChain = sweepChain && ClipperBase.isSweepSibling(outrec.owner, outrec);
      outrec.owner = outrec.owner.owner;
    }

    this.climbSweepOwner = sweepOwner;
    this.climbChainEnd = chainEnd;
    this.climbSweepChain = sweepChain;
  }

  private placeOutRec(outrec: OutRec, sweepOwner: OutRec | null, chainEnd: OutRec | null, sweepChain: boolean,
    polypath: PolyPathBase): void {
    // the chain ends at the root or inside a ring of the other type, as the sweep has it if that ring nests so
    outrec.nestsAsSweep = sweepChain && (outrec.owner === null || (outrec.owner === chainEnd &&
      chainEnd.isSweepRing && chainEnd.isSweepOuter !== outrec.isSweepOuter && chainEnd.nestsAsSweep));

    // past same-type siblings, the ring the climb accepts is the one the sweep puts the ring beside
    if (sweepChain && chainEnd !== null && chainEnd.isSweepRing &&
      chainEnd.isSweepOuter === outrec.isSweepOuter) sweepOwner = chainEnd;

    if (sweepOwner !== null) this.checkSweepOwner(outrec, sweepOwner, polypath);

    if (outrec.owner !== null) {
      outrec.polypath = outrec.owner.polypath!.addChild(outrec.path);
    } else {
      outrec.polypath = polypath.addChild(outrec.path);
    }
  }

  // An unplaced sibling keeps its sweep owner, and one placed as the sweep has it holds the parent the sweep gives it,
  // so a sibling of the ring's sweep type adds no nesting level, and nor does a ring joined into its owner
  private static isSweepSibling(owner: OutRec, outrec: OutRec): boolean {
    return (owner.isSweepRing && owner.isSweepOuter === outrec.isSweepOuter &&
      (owner.polypath === null || owner.nestsAsSweep)) || owner.isJoined;
  }

  // A vertex near the boundary can change sides after rounding
  private hasVertexClearlyOn(op1: OutPt, op2: OutPt, side: PointInPolygonResult): boolean {
    const k = 2;
    const p = { x: 0, y: 0 };
    let op = op1;
    do {
      const x = op.pt.x;
      const y = op.pt.y;
      if (this.pointInOpPolygon(op.pt, op2) === side) {
        let clear = true;
        for (let i = 0; i < 4 && clear; i++) {
          p.x = (i & 1) === 0 ? x - k : x + k;
          p.y = i < 2 ? y - k : y + k;
          clear = this.pointInOpPolygon(p, op2) === side;
        }
        if (clear) return true;
      }
      op = op.next!;
    } while (op !== op1);
    return false;
  }

  // Beyond 2^44 the sweep's rounding has nested rings where they don't lie. Only edges in the ring's band can share a
  // scanline with it, so input elsewhere can't change where the sweep closes it
  private isInputSmall(outrec: OutRec): boolean {
    const limit = 17592186044416; // 2^44
    const bands = this.sweepBands;

    if (bands.length === 0) {
      const all: number[][] = [];
      for (const lm of this.minimaList) {
        let v = lm.vertex;
        let top = v.pt.y;
        let bottom = v.pt.y;
        let small = true;
        do {
          if (v.pt.y < top) top = v.pt.y;
          if (v.pt.y > bottom) bottom = v.pt.y;
          small = small && Math.abs(v.pt.x) <= limit && Math.abs(v.pt.y) <= limit;
          v = v.next!;
        } while ((v.flags & VertexFlags.LocalMin) === VertexFlags.None);
        // the edge into the next minimum spans up to it
        if (v.pt.y > bottom) bottom = v.pt.y;
        all.push([top, bottom, small ? 1 : 0]);
      }
      all.sort((a, b) => a[0] - b[0]);

      for (const band of all) {
        const n = bands.length;
        if (n > 0 && band[0] <= bands[n - 2]) {
          if (band[1] > bands[n - 2]) bands[n - 2] = band[1];
          if (band[2] === 0) bands[n - 1] = 0;
        } else {
          bands.push(band[0], band[1], band[2]);
        }
      }
    }

    // the last band that starts at or before the ring's top
    let lo = 0;
    let hi = bands.length / 3;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (outrec.bounds.top < bands[mid * 3]) hi = mid; else lo = mid + 1;
    }
    return lo > 0 && bands[(lo - 1) * 3 + 2] === 1;
  }

  // At a ring's close the region right of the previous hot edge is the ring's exterior, which settles containment
  // exactly where vertex tests can't, as when the rings overlap by under a unit
  private checkSweepOwner(outrec: OutRec, sweepOwner: OutRec, polypath: PolyPathBase): void {
    if (!sweepOwner.isSweepRing) return;

    // an owner the sweep left unowned goes to the root unchanged, so it nests as the sweep has it before it's placed
    const atRoot = sweepOwner.polypath === null && sweepOwner.owner === null && this.checkBounds(sweepOwner);
    if (!atRoot && (sweepOwner.polypath === null || !sweepOwner.nestsAsSweep)) return;

    const inside = sweepOwner.isSweepOuter !== outrec.isSweepOuter;
    const expected = inside ? sweepOwner : sweepOwner.owner;

    if (outrec.owner !== expected) {
      if ((!inside && outrec.owner !== sweepOwner) || !this.isInputSmall(outrec) ||
        this.hasVertexClearlyOn(outrec.pts!, sweepOwner.pts!,
          inside ? PointInPolygonResult.IsOutside : PointInPolygonResult.IsInside)) return;

      outrec.owner = expected;
      // only an unowned sweep owner can still be unplaced here, and placing it climbs and nests no further
      if (expected !== null && expected.polypath === null) {
        this.recursiveCheckOwners(expected, polypath);
      }
    }

    outrec.nestsAsSweep = true;
  }

  protected cleanCollinear(outrec: OutRec | null): void {
    outrec = this.getRealOutRec(outrec);
    
    if (outrec === null || outrec.isOpen || outrec.isCleaned) return;
    outrec.isCleaned = true;

    if (!ClipperBase.isValidClosedPath(outrec.pts)) {
      outrec.pts = null;
      outrec.isDisposed = true;
      return;
    }

    if (!this.removeCollinear(outrec)) return;
    // TS: a split's rounded crossing can put points of what is left on a line, down to a ring without area, so what
    // a split leaves is cleaned again. C++ cleans once and returns such a ring
    while (this.fixSelfIntersects(outrec)) {
      if (outrec.pts === null) return;
      const wasTriangle = outrec.pts.prev === outrec.pts.next!.next;
      if (!this.removeCollinear(outrec)) return;
      // the points taken off enclosed no area, so a ring they leave as a triangle is the region it was and is kept.
      // It skips the very small triangle test below on purpose: that test's width check drops thin regions like it
      if (!wasTriangle && outrec.pts!.prev === outrec.pts!.next!.next) return;
    }

    // TS: a very small triangle, whether the sweep, the cleaning above or a split left it, is dropped as a leftover of
    // rounding only when its ring has a rounded point and the input shows no region there
    const op = outrec.pts;
    if (op !== null && outrec.hasRoundedPt && ClipperBase.isVerySmallTriangle(op) && !this.isRegionOfInput(op, outrec)) {
      outrec.pts = null;
      outrec.isDisposed = true;
    }
  }

  // removes the ring's collinear points, and returns false when that leaves no ring
  private removeCollinear(outrec: OutRec): boolean {
    let startOp = outrec.pts!;
    let op2: OutPt | null = startOp;

    while (true) {
      // NB if preserveCollinear == true, then only remove 180 deg. spikes
      if (op2 !== null && InternalClipper.isCollinear(op2.prev.pt, op2.pt, op2.next!.pt) &&
        ((op2.pt.x === op2.prev.pt.x && op2.pt.y === op2.prev.pt.y) || 
          (op2.pt.x === op2.next!.pt.x && op2.pt.y === op2.next!.pt.y) || 
          !this.preserveCollinear ||
          InternalClipper.dotProductSign(op2.prev.pt, op2.pt, op2.next!.pt) < 0)) {
        
        if (op2 === outrec.pts) {
          outrec.pts = op2.prev;
        }
        op2 = this.disposeOutPt(op2!);
        if (!ClipperBase.isValidClosedPath(op2)) {
          outrec.pts = null;
          outrec.isDisposed = true;
          return false;
        }
        startOp = op2!;
        continue;
      }
      if (op2 === null) break;
      op2 = op2.next!;
      if (op2 === startOp) break;
    }
    return true;
  }

  private static isValidClosedPath(op: OutPt | null): boolean {
    return op !== null && op.next !== op && op.next !== op.prev;
  }

  // TS: whether a very small triangle is a region of the input. It must have room for a point 0.7 from each side,
  // about as far as rounding moves a point. Then it is one when a side is an input edge, and otherwise the windings
  // at its centroid decide. A triangle met while resolveRegions cleans the rings is kept for it to decide
  private isRegionOfInput(op: OutPt, outrec: OutRec): boolean {
    const a = op.pt, b = op.next!.pt, c = op.prev.pt;
    const bx = b.x - a.x, by = b.y - a.y, cx = c.x - a.x, cy = c.y - a.y;
    if (Math.abs(bx * cy - by * cx) < 0.7 * (Math.hypot(bx, by) + Math.hypot(cx, cy) + Math.hypot(cx - bx, cy - by))) return false;
    if (this.hasInputSide(a, b, c)) return true;

    if (this.pendingRegions !== null) {
      this.pendingRegions.push(outrec);
      return true;
    }
    return this.resolveRegions(outrec);
  }

  // TS: decides the very small triangles that no input edge decides, and returns the answer for the first. A triangle
  // is a region when at its centroid the input is filled as the triangle claims and the other rings leave that for
  // it to say: none around an outer triangle, one outer ring around a hole. The other rings are cleaned first so
  // that they are as they will be returned, which finds the rest of these triangles. Then one pass over the input
  // and one over the rings serve them all, each edge going only to the centroids at its height
  private resolveRegions(first: OutRec): boolean {
    const pending: OutRec[] = [first];
    this.pendingRegions = pending;
    // cleaning a ring can add rings to the list
    for (let i = 0; i < this.outrecList.length; i++) {
      const ring = this.outrecList[i];
      if (ring.pts !== null && !ring.isOpen) this.cleanCollinear(ring);
    }
    this.pendingRegions = null;

    const regions: RegionQuery[] = [];
    for (const ring of pending) regions.push(new RegionQuery(ring));
    const grid = new RegionGrid(regions);

    // a closed path winds only around the centroids within its bounds
    const bounds: Rect64 = { left: 0, top: 0, right: 0, bottom: 0 };
    const scratch: RegionQuery[] = [];

    // a path is met at each of its local minima and walked at the first
    const walked = new Set<Vertex>();
    for (const lm of this.minimaList) {
      const start = lm.vertex;
      if (lm.isOpen || walked.has(start)) continue;
      bounds.left = bounds.right = start.pt.x;
      bounds.top = bounds.bottom = start.pt.y;
      let v = start;
      do {
        if ((v.flags & VertexFlags.LocalMin) !== VertexFlags.None) walked.add(v);
        ClipperBase.growBounds(bounds, v.pt);
        v = v.next!;
      } while (v !== start);
      const near = grid.within(bounds, scratch);
      if (near.length === 0) continue;
      const pathType = lm.polytype === PathType.Subject ? 0 : 1;
      do {
        ClipperBase.windAround(near, v.pt, v.next!.pt, pathType, null);
        v = v.next!;
      } while (v !== start);
    }

    const isPending = new Set(pending);
    for (const ring of this.outrecList) {
      const start = ring.pts;
      if (start === null || ring.isOpen || isPending.has(ring)) continue;
      bounds.left = bounds.right = start.pt.x;
      bounds.top = bounds.bottom = start.pt.y;
      let op = start;
      do {
        ClipperBase.growBounds(bounds, op.pt);
        op = op.next!;
      } while (op !== start);
      const near = grid.within(bounds, scratch);
      if (near.length === 0) continue;
      do {
        ClipperBase.windAround(near, op.pt, op.next!.pt, 2, null);
        op = op.next!;
      } while (op !== start);
    }

    // a triangle that is kept counts as a ring around the centroids of those after it
    let result = false;
    for (const region of regions) {
      const ring = region.ring;
      if (this.isRegionAtCentroid(region)) {
        if (ring === first) result = true;
        const a = ring.pts!.pt, b = ring.pts!.next!.pt, c = ring.pts!.prev.pt;
        bounds.left = bounds.right = a.x;
        bounds.top = bounds.bottom = a.y;
        ClipperBase.growBounds(bounds, b);
        ClipperBase.growBounds(bounds, c);
        const near = grid.within(bounds, scratch);
        ClipperBase.windAround(near, a, b, 2, ring);
        ClipperBase.windAround(near, b, c, 2, ring);
        ClipperBase.windAround(near, c, a, 2, ring);
      } else {
        ring.pts = null;
        ring.isDisposed = true;
      }
    }
    return result;
  }

  private isRegionAtCentroid(region: RegionQuery): boolean {
    if (Number.isNaN(region.subj) || Number.isNaN(region.clip)) return false;
    // closed paths are wound positive around what they fill, and holes negative
    if (region.others !== (region.isOuter ? 0 : 1)) return false;

    const inSubj = this.isFilledWinding(region.subj), inClip = this.isFilledWinding(region.clip);
    switch (this.cliptype) {
      case ClipType.Intersection: return (inSubj && inClip) === region.isOuter;
      case ClipType.Union: return (inSubj || inClip) === region.isOuter;
      case ClipType.Difference: return (inSubj && !inClip) === region.isOuter;
      case ClipType.Xor: return (inSubj !== inClip) === region.isOuter;
      default: return false;
    }
  }

  private static growBounds(bounds: Rect64, pt: Point64): void {
    if (pt.x < bounds.left) bounds.left = pt.x;
    else if (pt.x > bounds.right) bounds.right = pt.x;
    if (pt.y < bounds.top) bounds.top = pt.y;
    else if (pt.y > bounds.bottom) bounds.bottom = pt.y;
  }

  // TS: adds the winding of the edge from p to n around each centroid at a height the edge reaches, to the subject
  // (0), clip (1) or ring (2) count. The regions are sorted by height
  private static windAround(regions: RegionQuery[], p: Point64, n: Point64, count: number, self: OutRec | null): void {
    const yMin = p.y < n.y ? p.y : n.y, yMax = p.y < n.y ? n.y : p.y;
    let i = 0;
    let end = regions.length;
    while (i < end) {
      const mid = (i + end) >>> 1;
      if (regions[mid].height < yMin) i = mid + 1;
      else end = mid;
    }
    for (; i < regions.length && regions[i].height <= yMax; i++) {
      const region = regions[i];
      if (region.ring === self) continue;
      const py = 3 * (p.y - region.ay), ny = 3 * (n.y - region.ay), qy = region.qy;
      const px = 3 * (p.x - region.ax), nx = 3 * (n.x - region.ax), qx = region.qx;
      let wind: number;
      // an edge that crosses the centroid's height wholly to one side of it needs no more than its direction
      const crosses = (py <= qy) !== (ny <= qy);
      if (crosses && px < qx && nx < qx) continue;
      if (crosses && px > qx && nx > qx && px <= Number.MAX_SAFE_INTEGER && nx <= Number.MAX_SAFE_INTEGER) {
        wind = ny > py ? 1 : -1;
      } else {
        wind = ClipperBase.edgeWinding(px, py, nx, ny, qx, qy);
        if (wind === 0) continue;
      }
      if (count === 0) region.subj += wind;
      else if (count === 1) region.clip += wind;
      else region.others += wind;
    }
  }

  // TS: whether some closed input path has an edge between two of these three points. The first few triangles of a
  // run read through the input, which costs less than indexing it when there are no more of them
  private hasInputSide(a: Point64, b: Point64, c: Point64): boolean {
    if (this.inputTable === null) {
      if (this.inputSideScans++ >= 4) {
        this.indexInputVertices();
      } else {
        for (const lm of this.minimaList) {
          if (lm.isOpen) continue;
          // each closed path's edges run from one local minimum to the next
          let v = lm.vertex;
          do {
            const pt = v.pt, next = v.next!.pt;
            if (ClipperBase.isOneOf(pt, a, b, c) && ClipperBase.isOneOf(next, a, b, c) &&
              (pt.x !== next.x || pt.y !== next.y)) return true;
            v = v.next!;
          } while ((v.flags & VertexFlags.LocalMin) === VertexFlags.None);
        }
        return false;
      }
    }
    return this.isInputEdge(a, b) || this.isInputEdge(b, c) || this.isInputEdge(c, a);
  }

  private static isOneOf(pt: Point64, a: Point64, b: Point64, c: Point64): boolean {
    return (pt.x === a.x && pt.y === a.y) || (pt.x === b.x && pt.y === b.y) || (pt.x === c.x && pt.y === c.y);
  }

  private static hashPoint(pt: Point64): number {
    return Math.imul(pt.x | 0, 73856093) ^ Math.imul(pt.y | 0, 19349663) ^
      Math.imul((pt.x / 4294967296) | 0, 83492791) ^ Math.imul((pt.y / 4294967296) | 0, 2654435761);
  }

  // TS: the vertices of the closed input paths in a hash table by point, at least half empty
  private indexInputVertices(): void {
    const vertices = this.inputVertices;
    vertices.length = 0;
    for (const lm of this.minimaList) {
      if (lm.isOpen) continue;
      let v = lm.vertex;
      do {
        vertices.push(v);
        v = v.next!;
      } while ((v.flags & VertexFlags.LocalMin) === VertexFlags.None);
    }

    let size = 16;
    while (size < 2 * vertices.length) size *= 2;
    const table = new Int32Array(size).fill(-1);
    const mask = size - 1;
    for (let i = 0; i < vertices.length; i++) {
      let slot = ClipperBase.hashPoint(vertices[i].pt) & mask;
      while (table[slot] !== -1) slot = (slot + 1) & mask;
      table[slot] = i;
    }
    this.inputTable = table;
  }

  // TS: whether some closed input path has an edge between these two points
  private isInputEdge(pt1: Point64, pt2: Point64): boolean {
    const vertices = this.inputVertices;
    const table = this.inputTable!;
    const mask = table.length - 1;
    for (let slot = ClipperBase.hashPoint(pt1) & mask; table[slot] !== -1; slot = (slot + 1) & mask) {
      const v = vertices[table[slot]];
      if (v.pt.x !== pt1.x || v.pt.y !== pt1.y) continue;
      const prev = v.prev!.pt, next = v.next!.pt;
      if ((prev.x === pt2.x && prev.y === pt2.y) || (next.x === pt2.x && next.y === pt2.y)) return true;
    }
    return false;
  }

  private isFilledWinding(wind: number): boolean {
    switch (this.fillrule) {
      case FillRule.EvenOdd: return (wind & 1) !== 0;
      case FillRule.NonZero: return wind !== 0;
      case FillRule.Positive: return wind > 0;
      default: return wind < 0;
    }
  }

  // TS: the winding the edge from p to n adds around q, or NaN when q is on the edge or the coordinates are too
  // large to tell
  private static edgeWinding(px: number, py: number, nx: number, ny: number, qx: number, qy: number): number {
    if ((py <= qy) === (ny <= qy)) {
      // level with q, the edge holds q unless both ends are to one side of it
      if (py === qy && ny === qy) return (px < qx) === (nx < qx) && px !== qx && nx !== qx ? 0 : NaN;
      // an edge that only reaches q's level at one end holds q when that end is q
      return (py === qy && px === qx) || (ny === qy && nx === qx) ? NaN : 0;
    }
    const dx1 = nx - px, dy1 = ny - py, dx2 = qx - nx, dy2 = qy - ny;
    let side: number;
    // below 2^26 the products are exact
    if (dx1 < 67108864 && dx1 > -67108864 && dy1 < 67108864 && dy1 > -67108864 &&
      dx2 < 67108864 && dx2 > -67108864 && dy2 < 67108864 && dy2 > -67108864) {
      const cross = dx1 * dy2 - dy1 * dx2;
      side = cross > 0 ? 1 : cross < 0 ? -1 : 0;
    } else {
      if (!Number.isSafeInteger(px) || !Number.isSafeInteger(py) || !Number.isSafeInteger(nx) ||
        !Number.isSafeInteger(ny)) return NaN;
      side = InternalClipper.crossProductSign({ x: px, y: py }, { x: nx, y: ny }, { x: qx, y: qy });
    }
    if (side === 0) return NaN;
    return (ny > py) === (side > 0) ? side : 0;
  }

  private disposeOutPt(op: OutPt): OutPt | null {
    const result = (op.next === op ? null : op.next);
    op.prev.next = op.next;
    op.next!.prev = op.prev;
    return result;
  }

  // TS: returns whether it split the ring
  private fixSelfIntersects(outrec: OutRec): boolean {
    let op2 = outrec.pts!;
    if (op2.prev === op2.next!.next) {
      return false; // because triangles can't self-intersect
    }

    let split = false;
    while (true) {
      if (op2.next && op2.next.next && 
          this.boundingBoxesOverlap(op2.prev.pt, op2.pt, op2.next.pt, op2.next.next.pt) &&
          InternalClipper.segsIntersect(op2.prev.pt, op2.pt, op2.next.pt, op2.next.next.pt)) {
          if (op2 === outrec.pts || op2.next === outrec.pts) {
            outrec.pts = outrec.pts!.prev;
          }
          this.doSplitOp(outrec, op2);
          split = true;
          if (outrec.pts === null) return true;
          op2 = outrec.pts;
          if (op2.prev === op2.next!.next) break;
          continue;
      }

      op2 = op2.next!;
      if (op2 === outrec.pts) break;
    }
    return split;
  }

private doSplitOp(outrec: OutRec, splitOp: OutPt): void {
  // splitOp.prev <=> splitOp &&
  // splitOp.next <=> splitOp.next.next are intersecting
  const prevOp = splitOp.prev;
  const nextNextOp = splitOp.next!.next!;
  outrec.pts = prevOp;

  // doSplitOp is only reached when segments are known to intersect,
  // so the result is never null here.
  const ip = InternalClipper.getLineIntersectPt(
    prevOp.pt, splitOp.pt, splitOp.next!.pt, nextNextOp.pt)!;

  if (this.zCallbackInternal) {
    (this.zCallbackInternal as ZCallback64)(
      prevOp.pt, splitOp.pt, splitOp.next!.pt, nextNextOp.pt, ip);
  }

  const doubleArea1 = ClipperBase.areaOutPt(prevOp);
  const absDoubleArea1 = doubleArea1 < B0 ? -doubleArea1 : doubleArea1;
  
  if (absDoubleArea1 < B4) { // area < 2
    outrec.pts = null;
    outrec.isDisposed = true;
    return;
  }

  const doubleArea2 = this.areaTriangle(ip, splitOp.pt, splitOp.next!.pt);
  const absDoubleArea2 = doubleArea2 < B0 ? -doubleArea2 : doubleArea2;
  outrec.isSweepRing = false;
  // ip is a rounded crossing, and both pieces take it
  outrec.hasRoundedPt = true;

  // de-link splitOp and splitOp.next from the path
  // while inserting the intersection point
  if ((ip.x === prevOp.pt.x && ip.y === prevOp.pt.y) || (ip.x === nextNextOp.pt.x && ip.y === nextNextOp.pt.y)) {
    nextNextOp.prev = prevOp;
    prevOp.next = nextNextOp;
  } else {
    const newOp2 = new OutPt(ip, outrec);
    newOp2.prev = prevOp;
    newOp2.next = nextNextOp;
    nextNextOp.prev = newOp2;
    prevOp.next = newOp2;
  }

  // A smaller loop of opposite orientation is usually a spurious twist and is
  // dropped. But when it lies inside the remainder it is a hole the remainder
  // already covers (the loop's -1 cancels the remainder's +1): dropping it
  // fills that hole. Keep such a loop as its own (hole) path.
  if (absDoubleArea2 < B1) return; // as in C++
  // TS: both areas are doubled here. C++ compares the triangle's doubled area with the
  // path's own area, which keeps a twist of half the path's size as a path wound the wrong way.
  const isHoleOfRemainder = !(absDoubleArea2 > absDoubleArea1) &&
    ((doubleArea2 > B0) !== (doubleArea1 > B0));
  if (isHoleOfRemainder &&
      !ClipperBase.triangleInsidePath(prevOp, ip, splitOp.pt, splitOp.next!.pt)) return;

  const newOutRec = this.newOutRec();
  newOutRec.hasRoundedPt = true;
  // A kept hole is owned by the remainder, so a PolyTree nests it under
  // that path instead of listing it as a top-level outer (TS fix-up to #1109).
  newOutRec.owner = isHoleOfRemainder ? outrec : outrec.owner;
  splitOp.outrec = newOutRec;
  splitOp.next!.outrec = newOutRec;

  const newOp = new OutPt(ip, newOutRec);
  newOp.prev = splitOp.next!;
  newOp.next = splitOp;
  newOutRec.pts = newOp;
  splitOp.prev = newOp;
  splitOp.next!.next = newOp;

    if (!this.usingPolytree) return;
    
    if (this.path1InsidePath2(prevOp, newOp)) {
      if (newOutRec.splits === null) newOutRec.splits = [];
      newOutRec.splits.push(outrec.idx);
    } else {
      if (outrec.splits === null) outrec.splits = [];
      outrec.splits.push(newOutRec.idx);
    }
  }

  // returns true when the triangle's centroid has a non-zero winding number
  // relative to the closed path at op (the centroid is kept in doubles so that
  // it isn't rounded outside a very thin triangle)
  private static triangleInsidePath(op: OutPt, a: Point64, b: Point64, c: Point64): boolean {
    const x = (a.x + b.x + c.x) / 3;
    const y = (a.y + b.y + c.y) / 3;
    let winding = 0;
    let op2 = op;
    do {
      const p = op2.pt;
      const q = op2.next!.pt;
      const cross = (q.x - p.x) * (y - p.y) - (x - p.x) * (q.y - p.y);
      if (p.y <= y) {
        if (q.y > y && cross > 0) winding++;
      } else if (q.y <= y && cross < 0) {
        winding--;
      }
      op2 = op2.next!;
    } while (op2 !== op);
    return winding !== 0;
  }

  private static areaOutPt(op: OutPt): bigint {
    const maxCoord = InternalClipper.maxCoordForSafeAreaProduct;
    let area = 0.0;
    let allSmall = true;
    let op2 = op;
    do {
      const prev = op2.prev;
      const pt = op2.pt;
      if (Math.abs(prev.pt.x) >= maxCoord || Math.abs(prev.pt.y) >= maxCoord ||
        Math.abs(pt.x) >= maxCoord || Math.abs(pt.y) >= maxCoord) {
        allSmall = false;
        break;
      }
      area += (prev.pt.y + pt.y) * (prev.pt.x - pt.x);
      op2 = op2.next!;
    } while (op2 !== op);

    if (allSmall) {
      return BigInt(Math.round(area));
    }

    let areaBig = B0;
    op2 = op;
    do {
      const prev = op2.prev;
      if (Number.isSafeInteger(prev.pt.y) && Number.isSafeInteger(op2.pt.y) &&
        Number.isSafeInteger(prev.pt.x) && Number.isSafeInteger(op2.pt.x)) {
        const sumBig = BigInt(prev.pt.y) + BigInt(op2.pt.y);
        const diffBig = BigInt(prev.pt.x) - BigInt(op2.pt.x);
        areaBig += sumBig * diffBig;
      } else {
        const sum = prev.pt.y + op2.pt.y;
        const diff = prev.pt.x - op2.pt.x;
        areaBig += BigInt(Math.round(sum * diff));
      }
      op2 = op2.next!;
    } while (op2 !== op);
    return areaBig;
  }

  private areaTriangle(pt1: Point64, pt2: Point64, pt3: Point64): bigint {
    const maxCoord = InternalClipper.maxCoordForSafeAreaProduct;
    if (Math.abs(pt1.x) < maxCoord && Math.abs(pt1.y) < maxCoord &&
      Math.abs(pt2.x) < maxCoord && Math.abs(pt2.y) < maxCoord &&
      Math.abs(pt3.x) < maxCoord && Math.abs(pt3.y) < maxCoord) {
      const area = ((pt3.y + pt1.y) * (pt3.x - pt1.x) +
        (pt1.y + pt2.y) * (pt1.x - pt2.x) +
        (pt2.y + pt3.y) * (pt2.x - pt3.x));
      return BigInt(Math.round(area));
    }

    if (Number.isSafeInteger(pt1.x) && Number.isSafeInteger(pt1.y) &&
      Number.isSafeInteger(pt2.x) && Number.isSafeInteger(pt2.y) &&
      Number.isSafeInteger(pt3.x) && Number.isSafeInteger(pt3.y)) {
      const term1 = (BigInt(pt3.y) + BigInt(pt1.y)) * (BigInt(pt3.x) - BigInt(pt1.x));
      const term2 = (BigInt(pt1.y) + BigInt(pt2.y)) * (BigInt(pt1.x) - BigInt(pt2.x));
      const term3 = (BigInt(pt2.y) + BigInt(pt3.y)) * (BigInt(pt2.x) - BigInt(pt3.x));
      return term1 + term2 + term3;
    }

    const area = ((pt3.y + pt1.y) * (pt3.x - pt1.x) +
      (pt1.y + pt2.y) * (pt1.x - pt2.x) +
      (pt2.y + pt3.y) * (pt2.x - pt3.x));
    return BigInt(Math.round(area));
  }

  private isValidOwner(outRec: OutRec | null, testOwner: OutRec | null): boolean {
    while (testOwner !== null && testOwner !== outRec) {
      testOwner = testOwner.owner;
    }
    return testOwner === null;
  }

  private containsRect(rect: Rect64, rec: Rect64): boolean {
    return rec.left >= rect.left && rec.right <= rect.right &&
      rec.top >= rect.top && rec.bottom <= rect.bottom;
  }

  private checkSplitOwner(outrec: OutRec, splits: number[], skipOwner: OutRec | null): boolean {
    // A split's own splits are searched before it is. A row of holes split off one after another chains them as deep
    // as the row is long, so the searches waiting on a nested one are kept in a list instead of on the call stack
    let waiting: SplitSearch | null = null;
    let idx = 0;
    let split: OutRec = outrec;
    let step = SplitStep.Next;

    for (;;) {
      if (step === SplitStep.Next) {
        // nb: use indexing (not an iterator) in case 'splits' is modified inside this loop (#1029)
        if (idx >= splits.length) {
          if (waiting === null) return false;

          splits = waiting.splits;
          idx = waiting.idx;
          split = waiting.split;
          step = waiting.step;
          waiting = waiting.prev;
          continue;
        }

        split = this.outrecList[splits[idx]];
        step = SplitStep.Real;

        if (split.pts === null && split.splits !== null) {
          // emptied OutRecs can reference each other through their splits
          if (split.recursiveSplit === outrec) {
            ++idx;
            step = SplitStep.Next;
            continue;
          }

          split.recursiveSplit = outrec;
          waiting = { splits, idx, split, step, prev: waiting }; // #942
          splits = split.splits;
          idx = 0;
          step = SplitStep.Next;
          continue;
        }
      }

      if (step === SplitStep.Real) {
        const disposed = split.isDisposed;
        const real = this.getRealOutRec(split);

        // a disposed split leads on to its source's owner, which is no piece of the source
        if (real === null || real === outrec || (disposed && real === skipOwner) || real.recursiveSplit === outrec) {
          ++idx;
          step = SplitStep.Next;
          continue;
        }

        real.recursiveSplit = outrec; // #599
        split = real;
        step = SplitStep.Contains;

        if (real.splits !== null) {
          waiting = { splits, idx, split, step, prev: waiting };
          splits = real.splits;
          idx = 0;
          step = SplitStep.Next;
          continue;
        }
      }

      ++idx;
      step = SplitStep.Next;

      if (!this.checkBounds(split) ||
        !this.containsRect(split.bounds, outrec.bounds) ||
        !this.path1InsideOwner(outrec.pts!, split)) continue;

      if (!this.isValidOwner(outrec, split)) { // split is owned by outrec (#957)
        split.owner = outrec.owner;
        split.isSweepRing = false;
      }

      outrec.owner = split; // found in split
      return true;
    }
  }
}

// where a search of a split list resumes: at its next split, at that split's real ring, or at the containment test
const enum SplitStep { Next, Real, Contains }

interface SplitSearch {
  splits: number[];
  idx: number;
  split: OutRec;
  step: SplitStep;
  prev: SplitSearch | null;
}

export class Clipper64 extends ClipperBase {
  public zCallback?: ZCallback64;

  protected getZCallback(): ZCallback64 | undefined {
    return this.zCallback;
  }

  public addPath(path: Path64, polytype: PathType, isOpen: boolean = false): void {
    super.addPath(path, polytype, isOpen);
  }

  public addReuseableData(reuseableData: ReuseableDataContainer64): void {
    super.addReuseableData(reuseableData);
  }

public addPaths(paths: Paths64, polytype: PathType, isOpen: boolean = false): void {
  super.addPaths(paths, polytype, isOpen);
}

  public addSubject(paths: Paths64): void {
    this.addPaths(paths, PathType.Subject);
  }

  public addOpenSubject(paths: Paths64): void {
    this.addPaths(paths, PathType.Subject, true);
  }

  public addClip(paths: Paths64): void {
    this.addPaths(paths, PathType.Clip);
  }

  public execute(clipType: ClipType, fillRule: FillRule, solutionClosed: Paths64, solutionOpen?: Paths64): boolean;
  public execute(clipType: ClipType, fillRule: FillRule, polytree: PolyTree64, openPaths?: Paths64): boolean;
  public execute(clipType: ClipType, fillRule: FillRule, solutionOrTree: Paths64 | PolyTree64, openPathsOrSolutionOpen?: Paths64): boolean {
    if (Array.isArray(solutionOrTree)) {
      // Paths64 version
      const solutionClosed = solutionOrTree;
      const solutionOpen = openPathsOrSolutionOpen;
      
      solutionClosed.length = 0;
      if (solutionOpen) solutionOpen.length = 0;
      // (an earlier execute into a PolyTree on this clipper must not carry over)
      this.usingPolytree = false;

      // an exception (from a Z callback, say) escapes execute, as in C++, and the
      // clipper is still left clean for the next call
      try {
        this.executeInternal(clipType, fillRule);
        // (nothing is built after a failed sweep, as in C++)
        if (this.succeeded) this.buildPaths(solutionClosed, solutionOpen || []);
      } finally {
        this.clearSolutionOnly();
      }
      return this.succeeded;
    } else {
      // PolyTree64 version
      const polytree = solutionOrTree;
      const openPaths = openPathsOrSolutionOpen;
      
      polytree.clear();
      if (openPaths) openPaths.length = 0;
      this.usingPolytree = true;
      
      try {
        this.executeInternal(clipType, fillRule);
        if (this.succeeded) this.buildTree(polytree, openPaths || []);
      } finally {
        this.clearSolutionOnly();
      }
      return this.succeeded;
    }
  }
}

export class ClipperD extends ClipperBase {
  public zCallback?: ZCallbackD;
  private readonly scale: number;
  private readonly invScale: number;

  constructor(roundingDecimalPrecision: number = 2) {
    super();
    InternalClipper.checkPrecision(roundingDecimalPrecision);
    // TS: scaled by a power of ten, as in C#, so coordinates are rounded to the decimal
    // places asked for. C++ scales by the next power of two above it (128 for 2 places),
    // which keeps the scaling exact but puts results on a binary grid.
    this.scale = Math.pow(10, roundingDecimalPrecision);
    this.invScale = 1 / this.scale;
  }

  // TS: the callback is given the scaled integer points, as in C#; C++ scales them back
  // to PointD first. Z values of the input paths are not carried through ClipperD.
  protected getZCallback(): ZCallbackD | undefined {
    return this.zCallback;
  }

  private scalePathDFromInt(path: Path64, scale: number): PathD {
    const result: PathD = [];
    for (const pt of path) {
      result.push({
        x: pt.x * scale,
        y: pt.y * scale,
        z: pt.z || 0
      });
    }
    return result;
  }

  public buildPathsD(solutionClosed: PathsD, solutionOpen: PathsD): boolean {
    solutionClosed.length = 0;
    solutionOpen.length = 0;
    
    let i = 0;
    // outrecList.length is not static here because
    // CleanCollinear can indirectly add additional OutRec
    while (i < this.outrecList.length) {
      const outrec = this.outrecList[i++];
      if (outrec.pts === null) continue;

      const path: Path64 = [];
      if (outrec.isOpen) {
        // TS: an open path of 3 points is kept, as Clipper64 keeps it; C++ BuildPathD
        // applies the very small triangle test to open paths too
        if (ClipperBase.buildPath(outrec.pts, this.reverseSolution, true, path)) {
          solutionOpen.push(this.scalePathDFromInt(path, this.invScale));
        }
      } else {
        this.cleanCollinear(outrec);
        // closed paths should always return a Positive orientation
        // except when ReverseSolution == true
        if (ClipperBase.buildPath(outrec.pts, this.reverseSolution, false, path)) {
          solutionClosed.push(this.scalePathDFromInt(path, this.invScale));
        }
      }
    }
    return true;
  }

  public buildTreeD(polytree: PolyPathBase, solutionOpen: PathsD): void {
    polytree.clear();
    solutionOpen.length = 0;

    let i = 0;
    // outrecList.length is not static here because
    // BuildPathD below can indirectly add additional OutRec
    while (i < this.outrecList.length) {
      const outrec = this.outrecList[i++];
      if (outrec.pts === null) continue;
      
      if (outrec.isOpen) {
        const openPath: Path64 = [];
        if (ClipperBase.buildPath(outrec.pts, this.reverseSolution, true, openPath)) {
          solutionOpen.push(this.scalePathDFromInt(openPath, this.invScale));
        }
        continue;
      }
      
      if (this.checkBounds(outrec)) {
        this.recursiveCheckOwners(outrec, polytree);
      }
    }
  }

  public addPath(path: PathD, polytype: PathType, isOpen: boolean = false): void {
    const tmp: PathsD = [path];
    this.addPaths(tmp, polytype, isOpen);
  }

  public addPaths(paths: PathsD, polytype: PathType, isOpen: boolean = false): void {
    super.addPaths(Clipper.scalePaths64(paths, this.scale), polytype, isOpen);
  }

  public addSubject(path: PathD): void {
    this.addPath(path, PathType.Subject);
  }

  public addOpenSubject(path: PathD): void {
    this.addPath(path, PathType.Subject, true);
  }

  public addClip(path: PathD): void {
    this.addPath(path, PathType.Clip);
  }

  public addSubjectPaths(paths: PathsD): void {
    this.addPaths(paths, PathType.Subject);
  }

  public addOpenSubjectPaths(paths: PathsD): void {
    this.addPaths(paths, PathType.Subject, true);
  }

  public addClipPaths(paths: PathsD): void {
    this.addPaths(paths, PathType.Clip);
  }

  public execute(clipType: ClipType, fillRule: FillRule, solutionClosed: PathsD, solutionOpen?: PathsD): boolean;
  public execute(clipType: ClipType, fillRule: FillRule, polytree: PolyTreeD, openPaths?: PathsD): boolean;
  public execute(clipType: ClipType, fillRule: FillRule, solutionOrTree: PathsD | PolyTreeD, openPathsOrSolutionOpen?: PathsD): boolean {
    if (Array.isArray(solutionOrTree)) {
      // PathsD version - match C# implementation exactly
      const solutionClosed = solutionOrTree;
      const solutionOpen = openPathsOrSolutionOpen;
      
      // Use Paths64 internally like C# does
      const solClosed64: Paths64 = [];
      const solOpen64: Paths64 = [];
      
      solutionClosed.length = 0;
      if (solutionOpen) solutionOpen.length = 0;
      // (an earlier execute into a PolyTree on this clipper must not carry over)
      this.usingPolytree = false;

      // an exception escapes execute, as in C++ (see Clipper64.execute)
      try {
        this.executeInternal(clipType, fillRule);
        // Call regular buildPaths which includes cleanCollinear and fixSelfIntersects
        if (this.succeeded) this.buildPaths(solClosed64, solOpen64);
      } finally {
        this.clearSolutionOnly();
      }


      // Convert Paths64 to PathsD
      for (const path of solClosed64) {
        solutionClosed.push(this.scalePathDFromInt(path, this.invScale));
      }
      if (solutionOpen) {
        for (const path of solOpen64) {
          solutionOpen.push(this.scalePathDFromInt(path, this.invScale));
        }
      }
      
      return this.succeeded;
    } else {
      // PolyTreeD version
      const polytree = solutionOrTree;
      const openPaths = openPathsOrSolutionOpen;
      
      polytree.clear();
      if (openPaths) openPaths.length = 0;
      this.usingPolytree = true;
      polytree.scale = this.scale;
      
      try {
        this.executeInternal(clipType, fillRule);
        if (this.succeeded) this.buildTreeD(polytree, openPaths || []);
      } finally {
        this.clearSolutionOnly();
      }
      return this.succeeded;
    }
  }
}

// Forward declaration for Clipper class (plain object, avoids namespace IIFE)
export const Clipper = {
  area(path: Path64): number {
    return InternalClipper.area(path);
  },

  areaD(path: PathD): number {
    let a = 0.0;
    const cnt = path.length;
    if (cnt < 3) return 0.0;
    let prevPt = path[cnt - 1];
    for (const pt of path) {
      a += (prevPt.y + pt.y) * (prevPt.x - pt.x);
      prevPt = pt;
    }
    return a * 0.5;
  },

  scalePath64(path: PathD, scale: number): Path64 {
    return scalePathDTo64(path, scale);
  },

  scalePaths64(paths: PathsD, scale: number): Paths64 {
    const result: Paths64 = [];
    for (const path of paths) {
      result.push(Clipper.scalePath64(path, scale));
    }
    return result;
  },

  scalePathD(path: Path64, scale: number): PathD {
    const result: PathD = [];
    for (const pt of path) {
      result.push({
        x: pt.x * scale,
        y: pt.y * scale
      });
    }
    return result;
  },

  scalePathsD(paths: Paths64, scale: number): PathsD {
    const result: PathsD = [];
    for (const path of paths) {
      result.push(Clipper.scalePathD(path, scale));
    }
    return result;
  },
};