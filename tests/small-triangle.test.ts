// A three-point ring with two corners within a unit of each other is dropped as a leftover of rounding.
// An input triangle of that size is a region, and is returned (PolyClipping/Clipper2 #27).
import { describe, test, expect } from 'vitest';
import { Clipper, ClipType, FillRule, PolyTree64, type Paths64 } from '../src';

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
});
