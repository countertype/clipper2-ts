// Input that nests or chains deep enough to overflow the call stack when walked by recursion.
//
// Ported from PolyClipping/Clipper2 CPP/Tests (TestDeepInput, TestSimplifyPath), with their inputs and expected values.
import { describe, test, expect } from 'vitest';
import {
  Clipper, Clipper64, ClipType, FillRule, PolyTree64, PolyTreeD,
  type Path64, type PathD, type Paths64, type PolyPath64, type PolyPathD,
} from '../src';

// Runs work with nine tenths of the call stack already in use, where upstream runs it on a 64 KB stack, so recursion
// once per level of the input overflows
function runOnSmallStack<T>(work: () => T): T {
  const descend = <R>(n: number, f: () => R): R => n > 0 ? descend(n - 1, f) : f();
  const fits = (n: number): boolean => {
    try {
      descend(n, () => 0);
      return true;
    } catch {
      return false;
    }
  };

  let lo = 1;
  while (fits(lo * 2)) lo *= 2;
  let hi = lo * 2;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (fits(mid)) lo = mid; else hi = mid;
  }

  return descend(Math.floor(lo * 0.9), work);
}

describe('Deep input', () => {
  test('TestDeepPolyTree', () => {
    const levels = 20000;
    const tree = new PolyTree64();
    let node: PolyPath64 = tree;
    for (let i = 0; i < levels; i++) node = node.addChild(Clipper.makePath([0,0, 2,0, 2,2])) as PolyPath64;

    const [paths, area] = runOnSmallStack(() => [Clipper.polyTreeToPaths64(tree).length, tree.area()] as const);
    expect(paths).toBe(levels);
    expect(area).toBe(2 * levels);

    const treeD = new PolyTreeD();
    let nodeD: PolyPathD = treeD;
    for (let i = 0; i < levels; i++) nodeD = nodeD.addChildD(Clipper.makePathD([0,0, 2,0, 2,2])) as PolyPathD;

    const [pathsD, areaD] = runOnSmallStack(() => [Clipper.polyTreeToPathsD(treeD).length, treeD.area()] as const);
    expect(pathsD).toBe(levels);
    expect(areaD).toBe(2 * levels);
  });

  test('TestDeepRamerDouglasPeucker', () => {
    // The zigzag widens along the path, so every chord leaves the point beside its wide end farthest and each split
    // peels off one point, from the back of the range and, with the path reversed, from the front
    const path: Path64 = [];
    // (upstream has 4000 points, which the exact distances here make slow)
    for (let i = 0; i < 2000; i++) path.push({ x: i * 10, y: ((i & 1) ? -1000 : 1000) * (i + 1) });
    const pathD: PathD = path.map(pt => ({ x: pt.x, y: pt.y }));

    expect(runOnSmallStack(() => Clipper.ramerDouglasPeucker(path, 1))).toEqual(path);
    expect(runOnSmallStack(() => Clipper.ramerDouglasPeuckerD(pathD, 1))).toEqual(pathD);

    path.reverse();
    pathD.reverse();
    expect(runOnSmallStack(() => Clipper.ramerDouglasPeucker(path, 1))).toEqual(path);
    expect(runOnSmallStack(() => Clipper.ramerDouglasPeuckerD(pathD, 1))).toEqual(pathD);
  });

  test('TestRamerDouglasPeuckerNaNTolerance', () => {
    // a NaN tolerance never accepts a range, so the range holding the collinear point has to end by itself
    const path = Clipper.makePath([0,0, 5,0, 10,0, 10,10, 0,10]);
    expect(Clipper.ramerDouglasPeucker(path, NaN)).toEqual(Clipper.makePath([0,0, 10,0, 10,10, 0,10]));
    expect(Clipper.ramerDouglasPeuckerD(Clipper.makePathD([0,0, 5,0, 10,0, 10,10, 0,10]), NaN))
      .toEqual(Clipper.makePathD([0,0, 10,0, 10,10, 0,10]));
  });

  test('TestDeepSplitChain', () => {
    // An outline with a row of holes, fractured into one polygon by bridges from hole to hole. Each bridge's horizontal
    // join splits the next hole off the piece the last split left, and the island in the first hole is owned through
    // that whole chain
    const holes = 1500;
    const fractured: Path64 = [{ x: -10, y: 0 }, { x: 3, y: 0 }];

    for (let i = 0; i < holes; i++) {
      const x = 10 * i;
      if (i) fractured.push({ x: x + 3, y: 0 });
      fractured.push({ x: x + 3, y: 2 }, { x: x + 7, y: 2 }, { x: x + 7, y: 0 });
    }

    for (let i = holes - 1; i >= 0; i--) {
      const x = 10 * i;
      if (i !== holes - 1) fractured.push({ x: x + 7, y: 0 });
      fractured.push({ x: x + 7, y: -2 }, { x: x + 3, y: -2 }, { x: x + 3, y: 0 });
    }

    fractured.push({ x: -10, y: 0 }, { x: -10, y: -10 }, { x: 10 * holes, y: -10 }, { x: 10 * holes, y: 10 },
      { x: -10, y: 10 });

    const c = new Clipper64();
    c.addSubject([fractured, Clipper.makePath([4,-1, 6,-1, 6,1, 4,1])]);
    const solution = new PolyTree64();
    runOnSmallStack(() => c.execute(ClipType.Union, FillRule.NonZero, solution, []));

    expect(solution.count).toBe(1);
    expect(solution.child(0).count).toBe(holes);
    expect(solution.child(0).child(0).count).toBe(1);
  });

  test('TestDeepNesting', () => {
    // each pair of rectangles adds two rings around the last ones
    const count = 2000;
    const subject: Paths64 = [];

    for (let k = 0; k < count; k++) {
      subject.push(Clipper.makePath([-k, 5 - k, 3 + k, 5 - k, 3 + k, 9 + k, -k, 9 + k]));
      subject.push(Clipper.makePath([4 + k, 2 - k, 6 + k, 2 - k, 6 + k, 4 - k, 4 + k, 4 - k]));
    }

    const c = new Clipper64();
    c.addSubject(subject);
    const solution = new PolyTree64();
    const paths = runOnSmallStack(() => {
      c.execute(ClipType.Union, FillRule.EvenOdd, solution, []);
      return Clipper.polyTreeToPaths64(solution).length;
    });

    expect(paths).toBe(count + 3);

    // one ring at each level holds the rest
    let depth = 0;
    for (let pp: PolyPath64 = solution; pp.count; ++depth) {
      let i = 0;
      while (i + 1 < pp.count && !pp.child(i).count) ++i;
      pp = pp.child(i);
    }

    expect(depth).toBe(count - 2);
  });
});
