// A three-point ring with two corners within a unit of each other is dropped as a leftover of rounding.
// An input triangle of that size is a region, and is returned (PolyClipping/Clipper2 #27).
import { describe, test, expect } from 'vitest';
import { Clipper, Clipper64, ClipperBase, ClipType, FillRule, PointInPolygonResult, PolyTree64, type Paths64 } from '../src';

// the triangles reported in the issue, then a long thin one
const triangles: number[][] = [
  [0, 0, 1, 0, 0, 1], [3, 1, 8, 7, 9, 7], [0, 8, 8, 3, 9, 2], [4, 6, 5, 7, 9, 9], [0, 1, 1, 0, 10, 10],
  [3, 4, 4, 5, 10, 10], [6, 5, 9, 8, 9, 9], [4, 6, 8, 4, 9, 5], [2, 1, 10, 7, 10, 8], [1, 8, 1, 9, 6, 5],
  [0, 5, 8, 9, 9, 8], [0, 0, 100, 0, 0, 1],
];
const fillRules = [FillRule.NonZero, FillRule.EvenOdd];

const doubleArea = (t: number[]): number =>
  Math.abs((t[2] - t[0]) * (t[5] - t[1]) - (t[4] - t[0]) * (t[3] - t[1]));

describe('very small input triangles (PolyClipping/Clipper2 #27)', () => {
  for (const t of triangles) {
    test(`triangle ${t.join(',')}`, () => {
      const subj: Paths64 = [Clipper.makePath(t)];
      for (const fillRule of fillRules) {
        const kept = [
          Clipper.booleanOp(ClipType.Union, subj, subj, fillRule),
          Clipper.booleanOp(ClipType.Intersection, subj, subj, fillRule),
          Clipper.booleanOp(ClipType.Union, subj, [], fillRule),
        ];
        for (const solution of kept) {
          expect(solution.length).toBe(1);
          expect(solution[0].length).toBe(3);
          expect(Math.abs(Clipper.area(solution[0])) * 2).toBe(doubleArea(t));
        }
        expect(Clipper.booleanOp(ClipType.Xor, subj, subj, fillRule).length).toBe(0);
        expect(Clipper.booleanOp(ClipType.Difference, subj, subj, fillRule).length).toBe(0);
      }
    });
  }

  test('a PolyTree holds the triangle', () => {
    const subj: Paths64 = [Clipper.makePath([0, 0, 1, 0, 0, 1])];
    const tree = new PolyTree64();
    Clipper.booleanOpWithPolyTree(ClipType.Union, subj, [], tree, FillRule.NonZero);
    expect(tree.count).toBe(1);
    expect(tree.child(0).poly!.length).toBe(3);
  });

  test('scaled paths keep a triangle that is very small after scaling', () => {
    // at 2 decimal places these corners are 1 unit apart
    const subj = [Clipper.makePathD([0, 0, 0.01, 0, 0, 0.01])];
    const solution = Clipper.booleanOpD(ClipType.Union, subj, [], FillRule.NonZero, 2);
    expect(solution.length).toBe(1);
    expect(solution[0].length).toBe(3);
  });

  test('disjoint thin triangles are all returned', () => {
    const subj: Paths64 = [];
    for (let i = 0; i < 200; i++) subj.push(Clipper.makePath([i * 10, 0, i * 10 + 5, 0, i * 10, 1]));
    expect(Clipper.booleanOp(ClipType.Union, subj, [], FillRule.NonZero).length).toBe(200);
  });

  test('a very small triangle with a rounded crossing is dropped, as before', () => {
    // the overlap's corners at (7, 3 1/3) and (7 2/3, 4) round to make the triangle (8,4) (7,4) (7,3)
    const subj: Paths64 = [Clipper.makePath([8, 6, 7, 0, 7, 10])];
    const clip: Paths64 = [Clipper.makePath([1, 4, 9, 4, 3, 2])];
    expect(Clipper.booleanOp(ClipType.Intersection, subj, clip, FillRule.NonZero).length).toBe(0);
  });

  test('a thin lobe with a rounded crossing is kept (upstream 3f7132e2)', () => {
    // the crossing rounds to a unit beside the first vertex, which leaves one lobe a triangle about 140 long and
    // 1.4 wide with two corners very close together
    const subj: Paths64 = [Clipper.makePath([4983885, 1171476, 4983984, 1171376, 4983788, 1171580, 4983894, 1171485])];
    const inside = { x: 4983888, y: 1171474 };
    for (const fillRule of fillRules) {
      const solution = Clipper.booleanOp(ClipType.Union, subj, [], fillRule);
      expect(solution.length).toBe(2);
      expect(solution.filter(p => Clipper.pointInPolygon(inside, p) === PointInPolygonResult.IsInside).length).toBe(1);
      expect(solution.every(p => Clipper.isPositive(p))).toBe(true);

      const tree = new PolyTree64();
      Clipper.booleanOpWithPolyTree(ClipType.Union, subj, [], tree, fillRule);
      expect(tree.count).toBe(2);
    }
    // many of them, each with a side that is an input edge
    const many: Paths64 = [];
    for (let i = 0; i < 2000; i++) {
      many.push(Clipper.translatePath(Clipper.makePath([85, 476, 184, 376, -12, 580, 94, 485]), (i % 50) * 400, Math.floor(i / 50) * 400));
    }
    expect(Clipper.booleanOp(ClipType.Union, many, [], FillRule.NonZero).length).toBe(4000);

    // the same lobe is no region of the result where the clip covers it
    const cover: Paths64 = [Clipper.makePath([4983700, 1171300, 4984100, 1171300, 4984100, 1171700, 4983700, 1171700])];
    expect(Clipper.booleanOp(ClipType.Difference, subj, cover, FillRule.NonZero).length).toBe(0);
  });

  test('thin lobes with no side on one input edge are all kept', () => {
    // a vertex midway along the lobe's long side leaves none of its sides as one input edge, so the input's winding
    // at each lobe's centroid decides, however many there are
    const subj: Paths64 = [];
    for (let i = 0; i < 400; i++) {
      subj.push(Clipper.translatePath(Clipper.makePath([85, 476, 118, 438, 151, 400, -10, 589, 94, 485]), (i % 20) * 400, Math.floor(i / 20) * 400));
    }
    const clipper = new Clipper64();
    clipper.preserveCollinear = false;
    clipper.addSubject(subj);
    const solution: Paths64 = [];
    clipper.execute(ClipType.Union, FillRule.NonZero, solution);
    expect(solution.length).toBe(800);
    expect(solution.every(p => p.length === 3 && Clipper.isPositive(p))).toBe(true);

    const tree = new PolyTree64();
    clipper.execute(ClipType.Union, FillRule.NonZero, tree);
    expect(tree.count).toBe(800);
  });

  test('a centroid on an edge or at a vertex has no winding from that edge', () => {
    const edgeWinding = (ClipperBase as unknown as {
      edgeWinding(px: number, py: number, nx: number, ny: number, qx: number, qy: number): number;
    }).edgeWinding;
    const q = [5, 5];
    // every edge with an end at q, and level edges through q
    for (const other of [[9, 5], [1, 5], [5, 9], [5, 1], [9, 9], [1, 1], [9, 1], [1, 9]]) {
      expect(edgeWinding(q[0], q[1], other[0], other[1], q[0], q[1])).toBeNaN();
      expect(edgeWinding(other[0], other[1], q[0], q[1], q[0], q[1])).toBeNaN();
    }
    expect(edgeWinding(1, 5, 9, 5, 5, 5)).toBeNaN();
    expect(edgeWinding(9, 5, 1, 5, 5, 5)).toBeNaN();
    // level edges beside q, and edges that stay above or below it
    expect(edgeWinding(6, 5, 9, 5, 5, 5)).toBe(0);
    expect(edgeWinding(4, 5, 1, 5, 5, 5)).toBe(0);
    expect(edgeWinding(1, 1, 9, 4, 5, 5)).toBe(0);
    expect(edgeWinding(1, 9, 9, 6, 5, 5)).toBe(0);
    // an edge crossing q's height to its right winds by its direction, and one to its left does not
    expect(Math.abs(edgeWinding(8, 1, 8, 9, 5, 5)) + Math.abs(edgeWinding(2, 1, 2, 9, 5, 5))).toBe(1);
    expect(edgeWinding(8, 1, 8, 9, 5, 5) + edgeWinding(8, 9, 8, 1, 5, 5)).toBe(0);
    expect(edgeWinding(2, 1, 2, 9, 5, 5) + edgeWinding(2, 9, 2, 1, 5, 5)).toBe(0);
  });

  test('a thin triangle between rounded crossings is dropped where the input is not filled', () => {
    // three nearly coincident edges cross near (1483,1773), (1482,1774) and (1240,1492). Rounded, the crossings make
    // a triangle as wide as a thin lobe, but the edges leave nothing filled there
    const subj: Paths64 = [
      Clipper.makePath([2113, 239, 2044, 2427, 1841, 2431]),
      Clipper.makePath([2043, 2426, 278, 2244, 2149, 1513, 2043, 2427, 958, 1166, 280, 2246, 1841, 2431, 353, 142, 960, 1166]),
      Clipper.makePath([2111, 237, 960, 1165, 2043, 2427, 2045, 2428, 278, 2245, 279, 2246, 1843, 2432]),
    ];
    const clip: Paths64 = [
      Clipper.makePath([280, 2244, 2113, 237, 1842, 2432, 278, 2246]),
      Clipper.makePath([2045, 2426, 959, 1165, 2043, 2427, 2112, 238, 2044, 2428, 279, 2245, 2113, 238, 958, 1166]),
    ];
    const solution = Clipper.booleanOp(ClipType.Xor, subj, clip, FillRule.NonZero);
    expect(solution.some(p => p.some(pt => pt.x === 1240 && pt.y === 1492) && p.length === 3)).toBe(false);
    expect(Clipper.areaPaths(solution)).toBe(993922.5);
  });
});
