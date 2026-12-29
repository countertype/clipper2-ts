// Helper functions that differed from the C++ they were ported from
// (PolyClipping/Clipper2 clipper.h, clipper.core.h, clipper.rectclip.cpp, clipper.minkowski.h).
import { describe, test, expect } from 'vitest';
import { Clipper, FillRule, InternalClipper, Minkowski, type Path64, type PathD, type PathsD } from '../src';

const xy = (paths: { x: number, y: number }[][]): number[][][] => paths.map(p => p.map(q => [q.x, q.y]));

describe('rectClip', () => {
  test('rectClipD clips decimal paths at their precision, whatever the rect holds', () => {
    // rectClip takes a rect of whole numbers for a Rect64, so decimal paths need rectClipD
    // or an explicit precision
    const paths: PathsD = [[{ x: -5.123, y: 2.345 }, { x: 5.678, y: 2.345 }, { x: 5.678, y: 7.891 }, { x: -5.123, y: 7.891 }]];
    const expected = [[0, 7.89], [0, 2.35], [5.68, 2.35], [5.68, 7.89]];
    const whole = { left: 0, top: 0, right: 10, bottom: 10 };
    const fractional = { left: 0, top: 0, right: 10.5, bottom: 10.5 };
    const solutions = [
      Clipper.rectClipD(whole, paths),
      Clipper.rectClipD(whole, paths[0]),
      Clipper.rectClip(whole, paths, 2),
      Clipper.rectClip(fractional, paths),
    ];
    for (const solution of solutions) {
      expect(solution).toHaveLength(1);
      expect(solution[0]).toHaveLength(4);
      solution[0].forEach((pt, i) => {
        expect(pt.x).toBeCloseTo(expected[i][0], 9);
        expect(pt.y).toBeCloseTo(expected[i][1], 9);
      });
    }
    const lines = Clipper.rectClipLinesD(whole, [[{ x: -5.5, y: 5.25 }, { x: 5.678, y: 7.891 }]]);
    expect(lines).toHaveLength(1);
    expect(lines[0][1].x).toBeCloseTo(5.68, 9);
  });

  test('rectClip does not choose its form from the paths', () => {
    // the crossing of the same edge was (10,7) or (10,6.67) depending on a fraction elsewhere
    const rect = { left: 0, top: 0, right: 10, bottom: 10 };
    const crossing = (far: number): number[] => {
      const solution = Clipper.rectClip(rect, [[{ x: 5, y: 5 }, { x: 20, y: 10 }, { x: 5, y: far }]]);
      const pt = solution[0].find(q => q.x === 10 && q.y < 10)!;
      return [pt.x, pt.y];
    };
    expect(crossing(11)).toEqual([10, 7]);
    expect(crossing(11.5)).toEqual([10, 7]);
  });

  test('whole paths in a whole rect are clipped as integers', () => {
    expect(xy(Clipper.rectClip({ left: 0, top: 0, right: 10, bottom: 10 }, [Clipper.makePath([-5,2, 5,2, 5,7, -5,8])])))
      .toEqual([[[0,8], [0,2], [5,2], [5,7]]]);
  });

  test('a precision of 0 is used, not replaced by the default', () => {
    const paths: PathsD = [[{ x: -5.4, y: 2.4 }, { x: 5.4, y: 2.4 }, { x: 5.4, y: 7.6 }, { x: -5.4, y: 7.6 }]];
    expect(xy(Clipper.rectClip({ left: 0.4, top: 0.4, right: 10.4, bottom: 10.4 }, paths, 0)))
      .toEqual([[[0,8], [0,2], [5,2], [5,8]]]);
  });

  test('an edge along the top of the rect and through its corner is crossed at the right side, as in C++', () => {
    const rect = { left: 0, top: 0, right: 6, bottom: 4 };
    expect(xy(Clipper.rectClip(rect, [Clipper.makePath([2,0, 8,3, 4,1, 7,0])]))).toEqual([[[6,2], [4,1], [6,0], [2,0]]]);
    expect(xy(Clipper.rectClip(rect, [Clipper.makePath([4,0, 8,0, 3,2, 8,0])]))).toEqual([[[6,1]]]);
  });
});

describe('precision in the D functions', () => {
  const square = (o: number, size: number): PathD =>
    [{ x: o, y: o }, { x: o + size, y: o }, { x: o + size, y: o + size }, { x: o, y: o + size }];

  test('unionD takes a precision of 0, with and without a clip', () => {
    const expected = [[[10,5], [15,5], [15,15], [5,15], [5,10], [0,10], [0,0], [10,0]]];
    expect(xy(Clipper.unionD([square(0.4, 10)], [square(5.3, 10)], FillRule.NonZero, 0))).toEqual(expected);
    expect(xy(Clipper.unionD([square(0.4, 10), square(5.3, 10)], FillRule.NonZero, 0))).toEqual(expected);
  });
});

describe('Minkowski', () => {
  test('the D forms round half away from zero when scaling, as in C++', () => {
    const pattern: PathD = [{ x: 0, y: 0 }, { x: 2.5, y: 0 }, { x: 2.5, y: 2.5 }, { x: 0, y: 2.5 }];
    const path: PathD = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
    // 2.5 becomes 3 at no decimal places, so the sum reaches 13 and not 12
    const sum = Minkowski.sumD(pattern, path, true, 0);
    expect(Math.max(...sum.flat().map(pt => pt.x))).toBe(13);
    expect(xy(Clipper.minkowskiSumD(pattern, path, true, 0))).toEqual(xy(sum));
  });
});

describe('path simplifying helpers', () => {
  test('stripNearDuplicates drops every closing point near the first and keeps a lone point, as in C++', () => {
    expect(Clipper.stripNearDuplicates([{ x: 3, y: 3 }], 1, true)).toEqual([{ x: 3, y: 3 }]);
    expect(xy([Clipper.stripNearDuplicates([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0.5, y: 0 }, { x: 0, y: 0.9 }], 1, true)]))
      .toEqual([[[0,0], [10,0]]]);
  });

  test('ramerDouglasPeuckerD compares the end points exactly, as in C++', () => {
    const path: PathD = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 1e-13, y: 0 }];
    expect(Clipper.ramerDouglasPeuckerD(path, 1)).toHaveLength(5);
  });

  test('ramerDouglasPeucker keeps every corner of a path whose last point repeats its first (PolyClipping/Clipper2 #32)', () => {
    const square = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]];
    const kept = [[0, 0], [100, 0], [100, 100], [0, 100]];
    expect(Clipper.ramerDouglasPeucker(square.map(([x, y]) => ({ x, y })), 1).map(pt => [pt.x, pt.y])).toEqual(kept);
    expect(Clipper.ramerDouglasPeuckerD(square.map(([x, y]) => ({ x, y })), 1).map(pt => [pt.x, pt.y])).toEqual(kept);
  });
});

describe('path2ContainsPath1 on large paths', () => {
  test('edge midpoints still settle paths spanning up to 2^51', () => {
    // a hole touching its U-shaped owner at every vertex, 30 * 2^46 across
    const scaled = (pts: number[][]): Path64 => pts.map(([x, y]) => ({ x: x * 2 ** 46, y: y * 2 ** 46 }));
    const hole = scaled([[0,30], [0,0], [30,0], [30,30], [20,10], [10,10]]);
    const owner = scaled([[0,0], [30,0], [30,30], [20,30], [20,10], [10,10], [10,30], [0,30]]);
    expect(InternalClipper.path2ContainsPath1(hole, owner)).toBe(true);
  });
});

// Math.round gives -0 for values between -0.5 and 0. One -0 among the sweep's x positions
// makes V8 hold them as doubles, which slowed clipping by 5 to 8%.
test('roundToEven rounds halves to even and never returns negative zero', () => {
  const reference = (v: number): number => {
    const r = Math.round(v);
    return (v === r - 0.5 && (r & 1) !== 0) ? r - 1 : r;
  };
  const values = [0, -0, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 0.49999999999999994, -0.49999999999999994,
    -0.3, -0.0001, 2147483647.5, 2147483648.5, -2147483648.5, 4294967295.5,
    2 ** 52 + 1, -(2 ** 52 + 1), 2 ** 53 - 1, 4503599627370497.5, -4503599627370497.5, 1e300, -1e300];
  let seed = 7;
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 20000; i++) {
    values.push((rnd() - 0.5) * 10 ** (rnd() * 18), Math.round((rnd() - 0.5) * 1e6) + 0.5);
  }
  for (const v of values) {
    const r = InternalClipper.roundToEven(v);
    expect(r).toBe(reference(v) + 0);
    expect(Object.is(r, -0)).toBe(false);
  }
  expect(InternalClipper.roundToEven(NaN)).toBeNaN();
  expect(InternalClipper.roundToEven(Infinity)).toBe(Infinity);
  expect(InternalClipper.roundToEven(-Infinity)).toBe(-Infinity);
});
