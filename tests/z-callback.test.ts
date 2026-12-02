import { describe, it, expect } from 'vitest';
import { Clipper64, ClipperD, ClipType, FillRule, Point64, PointD, Paths64, PathsD, ZCallback64, ZCallbackD, ClipperOffset, JoinType, EndType } from '../src/index';
import { Clipper } from '../src/Clipper';

/**
 * Z-coordinate callback tests
 * Ported from CSharp/Clipper2Lib.Tests/Tests2/Tests/TestZCallback1.cs
 */

// Test callback that sets Z to 1 at intersections
class TestCallbacks {
  myCallback64(bot1: Point64, top1: Point64, bot2: Point64, top2: Point64, intersectPt: Point64): void {
    intersectPt.z = 1;
  }

  myCallbackD(bot1: PointD, top1: PointD, bot2: PointD, top2: PointD, intersectPt: PointD): void {
    intersectPt.z = 1;
  }
}

describe('Z Callback Tests (Point64)', () => {
  it('should call Z callback for subject union (Point64)', () => {
    const solution: Paths64 = [];
    const subject: Paths64 = [];
    subject.push(Clipper.makePath([100, 50, 10, 79, 65, 2, 65, 98, 10, 21]));

    const c64 = new Clipper64();
    const ct = new TestCallbacks();

    c64.zCallback = ct.myCallback64.bind(ct);
    c64.addSubject(subject);
    c64.execute(ClipType.Union, FillRule.NonZero, solution);

    // Check that the Z for every second vertex == 1
    expect(solution).toHaveLength(1);
    expect(solution[0]).toHaveLength(10);
    
    for (let i = 0; i < solution[0].length; i++) {
      if ((i & 1) === 1) {
        expect(solution[0][i].z).toBe(0);
      } else {
        expect(solution[0][i].z).toBe(1);
      }
    }
  });

  it('should call Z callback for subject+clip union (Point64)', () => {
    const solution: Paths64 = [];
    const subject: Paths64 = [];
    const clip: Paths64 = [];
    
    // Union two triangles
    subject.push(Clipper.makePath([10, 30, 80, 30, 45, 90]));
    clip.push(Clipper.makePath([10, 70, 80, 70, 45, 10]));

    const c64 = new Clipper64();
    const ct = new TestCallbacks();

    c64.zCallback = ct.myCallback64.bind(ct);
    c64.addSubject(subject);
    c64.addClip(clip);
    c64.execute(ClipType.Union, FillRule.NonZero, solution);

    // Check that the Z for every second vertex == 1
    expect(solution).toHaveLength(1);
    expect(solution[0]).toHaveLength(12);
    
    for (let i = 0; i < solution[0].length; i++) {
      if ((i & 1) === 1) {
        expect(solution[0][i].z).toBe(0);
      } else {
        expect(solution[0][i].z).toBe(1);
      }
    }
  });

  // PolyClipping/Clipper2#16, as tested upstream
  it('calls the Z callback for a point made by a join at a crossing', () => {
    // (2,2) is made by checkJoinRight after subject (2,3)-(0,0) crosses clip (0,5)-(3,0)
    const subject: Paths64 = [
      [{ x: 0, y: 2, z: 1 }, { x: 2, y: 3, z: 2 }, { x: 0, y: 0, z: 3 }],
      [{ x: 0, y: 5, z: 4 }, { x: 3, y: 3, z: 5 }, { x: 0, y: 0, z: 6 }],
    ];
    const clip: Paths64 = [[{ x: 3, y: 0, z: 7 }, { x: 2, y: 4, z: 8 }, { x: 0, y: 5, z: 9 }]];

    const c64 = new Clipper64();
    c64.zCallback = (bot1, top1, bot2, top2, pt) => {
      pt.z = bot1.z! * 1000 + top1.z! * 100 + bot2.z! * 10 + top2.z!;
    };
    c64.addSubject(subject);
    c64.addClip(clip);
    const solution: Paths64 = [];
    c64.execute(ClipType.Intersection, FillRule.NonZero, solution);

    expect(solution).toHaveLength(1);
    expect(solution[0].map(pt => [pt.x, pt.y])).toEqual([[2, 4], [0, 5], [2, 2]]);
    expect(solution[0][2].z).toBe(2397);
    // the input points are left as given
    expect(subject[0].map(pt => pt.z)).toEqual([1, 2, 3]);
  });

  it('gives every output point an input z or the callback z', () => {
    // each needs a different one of: split, the left and right join checks, and
    // crossings from the intersection list and from a horizontal with and without open paths
    const cases: [number[][], number[][], number[][], FillRule][] = [
      [[[2,5, 4,1, 3,3, 1,3, 4,2]], [], [], FillRule.Positive],
      [[[6,1, 2,6, 8,2, 3,1, 1,3]], [[7,9, 4,7, 1,0]], [], FillRule.Positive],
      [[[0,5, 4,5, 1,4, 1,0]], [], [[3,2, 5,5, 5,5, 0,2]], FillRule.EvenOdd],
      [[[9,2, 5,3, 0,3, 4,0, 4,0]], [[0,8, 0,5, 2,8, 4,1]], [], FillRule.Negative],
      [[[7,8, 2,7, 9,7, 8,4, 1,0, 5,3, 3,5, 7,4]], [], [[4,3, 7,6, 1,2, 7,2]], FillRule.EvenOdd],
    ];
    const withZ = (paths: number[][]): Paths64 => paths.map(c => Clipper.makePath(c).map(pt => ({ ...pt, z: 1 })));
    for (const [subject, clip, open, fillRule] of cases) {
      const c64 = new Clipper64();
      c64.zCallback = (_bot1, _top1, _bot2, _top2, pt) => { pt.z = 7; };
      c64.addSubject(withZ(subject));
      c64.addClip(withZ(clip));
      c64.addOpenSubject(withZ(open));
      const closed: Paths64 = [];
      const opened: Paths64 = [];
      c64.execute(ClipType.Union, fillRule, closed, opened);
      const zs = closed.concat(opened).flat().map(pt => pt.z);
      expect(zs.length).toBeGreaterThan(0);
      expect(zs.filter(z => z !== 1 && z !== 7)).toEqual([]);
    }
  });
});

describe('Z Callback Tests (PointD)', () => {
  it('should call Z callback for subject union (PointD)', () => {
    const solution: PathsD = [];
    const subject: PathsD = [];
    subject.push(Clipper.makePathD([100, 50, 10, 79, 65, 2, 65, 98, 10, 21]));

    const cD = new ClipperD();
    const ct = new TestCallbacks();

    cD.zCallback = ct.myCallbackD.bind(ct);
    cD.addSubjectPaths(subject);
    cD.execute(ClipType.Union, FillRule.NonZero, solution);

    // Check that the Z for every second vertex == 1
    expect(solution).toHaveLength(1);
    expect(solution[0]).toHaveLength(10);
    
    for (let i = 0; i < solution[0].length; i++) {
      if ((i & 1) === 1) {
        expect(solution[0][i].z).toBe(0);
      } else {
        expect(solution[0][i].z).toBe(1);
      }
    }
  });

  it('should call Z callback for subject+clip union (PointD)', () => {
    const solution: PathsD = [];
    const subject: PathsD = [];
    const clip: PathsD = [];
    
    // Union two triangles
    subject.push(Clipper.makePathD([10, 30, 80, 30, 45, 90]));
    clip.push(Clipper.makePathD([10, 70, 80, 70, 45, 10]));

    const cD = new ClipperD();
    const ct = new TestCallbacks();

    cD.zCallback = ct.myCallbackD.bind(ct);
    cD.addSubjectPaths(subject);
    cD.addClipPaths(clip);
    cD.execute(ClipType.Union, FillRule.NonZero, solution);

    // Check that the Z for every second vertex == 1
    expect(solution).toHaveLength(1);
    expect(solution[0]).toHaveLength(12);
    
    for (let i = 0; i < solution[0].length; i++) {
      if ((i & 1) === 1) {
        expect(solution[0][i].z).toBe(0);
      } else {
        expect(solution[0][i].z).toBe(1);
      }
    }
  });

  it('should handle Z coordinates with actual values (PointD)', () => {
    const c = new ClipperD(5);
    const bitePoly: PathsD = [[
      { x: 5, y: 5, z: 5 },
      { x: 10, y: 5, z: 5 },
      { x: 10, y: 10, z: 5 },
      { x: 5, y: 10, z: 5 }
    ]];

    const surfacePoly: PathsD = [[
      { x: 0, y: 0, z: 5 },
      { x: 15, y: 0, z: 5 },
      { x: 15, y: 15, z: 5 },
      { x: 0, y: 15, z: 5 }
    ]];

    c.addSubjectPaths(surfacePoly);
    c.addClip(bitePoly[0]);
    const solution: PathsD = [];

    c.execute(ClipType.Difference, FillRule.EvenOdd, solution);
    
    // Should execute without error
    expect(solution).toBeDefined();
    expect(solution.length).toBeGreaterThan(0);
  });
});

describe('Offset Z propagation', () => {
  // Z values on input points should survive through all offset join types.
  // The C# reference does this via #if USINGZ blocks in each join function;
  // we always carry Z (single-build), so every output point from offset
  // should inherit Z from its source vertex.

  const square: Paths64 = [[
    { x: 0, y: 0, z: 42 },
    { x: 100, y: 0, z: 42 },
    { x: 100, y: 100, z: 42 },
    { x: 0, y: 100, z: 42 }
  ]];

  function allZ(paths: Paths64): number[] {
    return paths.flatMap(p => p.map(pt => pt.z || 0));
  }

  it('should preserve Z through Miter offset', () => {
    const solution: Paths64 = [];
    const co = new ClipperOffset();
    co.addPaths(square, JoinType.Miter, EndType.Polygon);
    co.execute(10, solution);

    expect(solution.length).toBeGreaterThan(0);
    const zValues = allZ(solution);
    expect(zValues.length).toBeGreaterThan(0);
    for (const z of zValues) {
      expect(z).toBe(42);
    }
  });

  it('should preserve Z through Square offset', () => {
    const solution: Paths64 = [];
    const co = new ClipperOffset();
    co.addPaths(square, JoinType.Square, EndType.Polygon);
    co.execute(10, solution);

    expect(solution.length).toBeGreaterThan(0);
    const zValues = allZ(solution);
    expect(zValues.length).toBeGreaterThan(0);
    for (const z of zValues) {
      expect(z).toBe(42);
    }
  });

  it('should preserve Z through Bevel offset', () => {
    const solution: Paths64 = [];
    const co = new ClipperOffset();
    co.addPaths(square, JoinType.Bevel, EndType.Polygon);
    co.execute(10, solution);

    expect(solution.length).toBeGreaterThan(0);
    const zValues = allZ(solution);
    expect(zValues.length).toBeGreaterThan(0);
    for (const z of zValues) {
      expect(z).toBe(42);
    }
  });

  it('should preserve Z through Round offset', () => {
    const solution: Paths64 = [];
    const co = new ClipperOffset();
    co.addPaths(square, JoinType.Round, EndType.Polygon);
    co.execute(10, solution);

    expect(solution.length).toBeGreaterThan(0);
    const zValues = allZ(solution);
    expect(zValues.length).toBeGreaterThan(0);
    for (const z of zValues) {
      expect(z).toBe(42);
    }
  });

  it('should preserve Z through open path offset', () => {
    const openPath: Paths64 = [[
      { x: 0, y: 50, z: 7 },
      { x: 50, y: 50, z: 7 },
      { x: 100, y: 50, z: 7 }
    ]];

    const solution: Paths64 = [];
    const co = new ClipperOffset();
    co.addPaths(openPath, JoinType.Round, EndType.Round);
    co.execute(10, solution);

    expect(solution.length).toBeGreaterThan(0);
    const zValues = allZ(solution);
    expect(zValues.length).toBeGreaterThan(0);
    for (const z of zValues) {
      expect(z).toBe(7);
    }
  });

  it('should preserve Z through single-point offset', () => {
    const point: Paths64 = [[{ x: 50, y: 50, z: 99 }]];

    const solution: Paths64 = [];
    const co = new ClipperOffset();
    co.addPaths(point, JoinType.Round, EndType.Round);
    co.execute(10, solution);

    expect(solution.length).toBeGreaterThan(0);
    const zValues = allZ(solution);
    expect(zValues.length).toBeGreaterThan(0);
    for (const z of zValues) {
      expect(z).toBe(99);
    }
  });

  it('should preserve per-vertex Z through offset', () => {
    // Each vertex has a different Z; output points should inherit
    // from the source vertex that generated them.
    const tri: Paths64 = [[
      { x: 0, y: 0, z: 1 },
      { x: 100, y: 0, z: 2 },
      { x: 50, y: 100, z: 3 }
    ]];

    const solution: Paths64 = [];
    const co = new ClipperOffset();
    co.addPaths(tri, JoinType.Miter, EndType.Polygon);
    co.execute(10, solution);

    expect(solution.length).toBeGreaterThan(0);
    const zValues = allZ(solution);
    expect(zValues.length).toBeGreaterThan(0);
    // Every output Z should be one of the input Z values (1, 2, or 3)
    for (const z of zValues) {
      expect([1, 2, 3]).toContain(z);
    }
  });
});

describe('Z Callback in doSplitOp (issue #31)', () => {
  it('should invoke zCallback when fixing self-intersections in output', () => {
    const callbackPoints: Point64[] = [];

    const c64 = new Clipper64();
    c64.zCallback = (_bot1, _top1, _bot2, _top2, intersectPt) => {
      intersectPt.z = 99;
      callbackPoints.push({ ...intersectPt });
    };

    // A bowtie subject triggers fixSelfIntersects -> doSplitOp.
    // The self-crossing at the pinch point goes through doSplitOp's
    // getLineIntersectPt, which should now invoke zCallback.
    const subject: Paths64 = [
      Clipper.makePath([0, 0, 100, 100, 100, 0, 0, 100])
    ];

    c64.addSubject(subject);
    const solution: Paths64 = [];
    c64.execute(ClipType.Union, FillRule.NonZero, solution);

    expect(solution.length).toBeGreaterThan(0);

    // The callback should have been invoked for the split intersection
    const splitCallbacks = callbackPoints.filter(p => p.z === 99);
    expect(splitCallbacks.length).toBeGreaterThan(0);
  });

  it('should invoke zCallback in doSplitOp for ClipperD', () => {
    const callbackPoints: PointD[] = [];

    const cD = new ClipperD();
    cD.zCallback = (_bot1, _top1, _bot2, _top2, intersectPt) => {
      intersectPt.z = 77;
      callbackPoints.push({ ...intersectPt });
    };

    const subject: PathsD = [
      Clipper.makePathD([0, 0, 100, 100, 100, 0, 0, 100])
    ];

    cD.addSubjectPaths(subject);
    const solution: PathsD = [];
    cD.execute(ClipType.Union, FillRule.NonZero, solution);

    expect(solution.length).toBeGreaterThan(0);

    const splitCallbacks = callbackPoints.filter(p => p.z === 77);
    expect(splitCallbacks.length).toBeGreaterThan(0);
  });

  it('a Z callback does not change the input points', () => {
    // output points used to be the very objects of the input vertices, so writing z
    // in the callback changed the caller's paths and the z later callbacks were given
    const withZ = (arr: number[]): Point64[] => Clipper.makePath(arr).map(pt => ({ x: pt.x, y: pt.y, z: 7 }));
    const subject: Paths64 = [withZ([-6,9, 12,-6, 5,19, 12,19]), withZ([13,4, -3,5, -11,-13])];
    const clip: Paths64 = [withZ([-17,-16, -8,-5, 15,-1, 1,7, -20,-14, -15,0, 5,12]), withZ([-5,-10, -17,-5, -12,-1])];

    const c64 = new Clipper64();
    const seen: number[] = [];
    c64.zCallback = (bot1, top1, bot2, top2, intersectPt) => {
      seen.push(bot1.z!, top1.z!, bot2.z!, top2.z!);
      intersectPt.z = 999;
    };
    c64.addSubject(subject);
    c64.addClip(clip);
    const solution: Paths64 = [];
    c64.execute(ClipType.Difference, FillRule.NonZero, solution);

    expect(solution.length).toBeGreaterThan(0);
    expect(solution.flat().some(pt => pt.z === 999)).toBe(true);
    for (const pt of [...subject, ...clip].flat()) expect(pt.z).toBe(7);
    // the callback is only ever handed the z of the input edges, never one it set itself
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(z => z === 7)).toBe(true);
  });
});












