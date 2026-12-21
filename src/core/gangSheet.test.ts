import { describe, expect, test } from "bun:test";
import { arrangeGangSheet, type GangSheetLayout } from "./gangSheet";

const GAP = 0.25;
const overlaps = ({ placements }: GangSheetLayout, gap = GAP) =>
  placements.some((left, index) =>
    placements
      .slice(index + 1)
      .some(
        (right) =>
          left.xIn < right.xIn + right.widthIn + gap - 1e-6 &&
          right.xIn < left.xIn + left.widthIn + gap - 1e-6 &&
          left.yIn < right.yIn + right.heightIn + gap - 1e-6 &&
          right.yIn < left.yIn + left.heightIn + gap - 1e-6,
      ),
  );

describe("arrangeGangSheet", () => {
  test("fills the film edge to edge", () => {
    const layout = arrangeGangSheet(
      [{ copies: 4, heightIn: 4, id: "logo", widthIn: 5.3125 }],
      { gapIn: GAP },
    );
    expect(layout.lengthIn).toBeCloseTo(4);
    expect(layout.placements).toHaveLength(4);
  });

  test("turns a piece when that saves film", () => {
    const wide = [{ copies: 2, heightIn: 20, id: "back", widthIn: 10 }];
    expect(arrangeGangSheet(wide).lengthIn).toBe(20);
    const tall = [{ copies: 1, heightIn: 20, id: "strip", widthIn: 3 }];
    expect(arrangeGangSheet(tall).lengthIn).toBe(3);
    expect(arrangeGangSheet(tall, { rotate: false }).lengthIn).toBe(20);
  });

  test("small pieces go beside big ones, never on top of them", () => {
    const layout = arrangeGangSheet([
      { copies: 1, heightIn: 12, id: "back", widthIn: 12 },
      { copies: 6, heightIn: 3, id: "chest", widthIn: 4 },
    ]);
    expect(layout.lengthIn).toBe(12);
    expect(overlaps(layout)).toBe(false);
  });

  test("a mixed run stays on the film, apart, and well packed", () => {
    const designs = Array.from({ length: 12 }, (_unused, index) => ({
      copies: (index % 5) + 1,
      heightIn: 1.5 + ((index * 7) % 11),
      id: `d${index}`,
      widthIn: 2 + ((index * 5) % 9),
    }));
    const layout = arrangeGangSheet(designs);
    expect(layout.unplaced).toEqual([]);
    expect(overlaps(layout)).toBe(false);
    layout.placements.forEach((piece) => {
      expect(piece.xIn).toBeGreaterThanOrEqual(0);
      expect(piece.xIn + piece.widthIn).toBeLessThanOrEqual(22 + 1e-6);
    });
    expect(layout.utilization).toBeGreaterThan(0.75);
    expect(arrangeGangSheet([...designs].reverse())).toEqual(layout);
  });

  test("says what did not fit", () => {
    const layout = arrangeGangSheet(
      [
        { copies: 1, heightIn: 30, id: "banner", widthIn: 25 },
        { copies: 3, heightIn: 10, id: "back", widthIn: 20 },
      ],
      { maxLengthIn: 21 },
    );
    expect(layout.placements).toHaveLength(2);
    expect(layout.unplaced).toEqual([
      { copy: 0, designId: "banner" },
      { copy: 2, designId: "back" },
    ]);
  });
});
