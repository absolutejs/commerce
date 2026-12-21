// Laying designs out on a roll of film. `gangSheetPlan` guesses how much film
// a run needs; this says where every piece goes, so the sheet can be shown,
// charged for and printed from the same answer.

export type GangSheetDesign = {
  /** The host's own id, returned on every copy. */
  id: string;
  widthIn: number;
  heightIn: number;
  copies: number;
};

export type GangSheetPlacement = {
  designId: string;
  /** Which copy of the design this is, from 0. */
  copy: number;
  /** Top-left corner of the space it takes, from the sheet's top-left. */
  xIn: number;
  yIn: number;
  /** Space taken on the film, so already swapped when `rotated`. */
  widthIn: number;
  heightIn: number;
  /** Turned a quarter turn clockwise to fit better. */
  rotated: boolean;
};

export type GangSheetLayout = {
  /** Film used, unrounded. */
  lengthIn: number;
  placements: GangSheetPlacement[];
  /** Copies that fit nowhere: too wide for the film, or past `maxLengthIn`. */
  unplaced: { copy: number; designId: string }[];
  /** Printed area as a fraction of the film used (0–1). */
  utilization: number;
};

export type GangSheetOptions = {
  /** Printable width of the film. Default 22. */
  filmWidthIn?: number;
  /** Space kept between pieces, for cutting them apart. Default 0.25. */
  gapIn?: number;
  /** Longest sheet that can be printed in one piece. Default: no limit. */
  maxLengthIn?: number;
  /** Turn a piece when that saves film. Default true. */
  rotate?: boolean;
};

type Step = { widthIn: number; xIn: number; yIn: number };
type Piece = { copy: number; design: GangSheetDesign };
type Spot = { rotated: boolean; xIn: number; yIn: number };

const DEFAULT_FILM_WIDTH_IN = 22;
const DEFAULT_GAP_IN = 0.25;
/** Room for floating-point dust, far below anything a printer can resolve. */
const EPSILON_IN = 1e-6;

/** The highest film already used under a piece starting at `steps[start]`. */
const restingPlace = (
  steps: Step[],
  start: number,
  widthIn: number,
  rollIn: number,
) => {
  const from = steps[start];
  if (!from || from.xIn + widthIn > rollIn + EPSILON_IN) return null;
  let left = widthIn;
  let yIn = 0;
  for (let index = start; left > EPSILON_IN; index += 1) {
    const step = steps[index];
    if (!step) return null;
    yIn = Math.max(yIn, step.yIn);
    left -= step.widthIn;
  }

  return { xIn: from.xIn, yIn };
};

/** Raise the outline over the space a piece now takes. */
const cover = (steps: Step[], piece: Step): Step[] => {
  const end = piece.xIn + piece.widthIn;
  const next = steps.flatMap((step) => {
    const stepEnd = step.xIn + step.widthIn;
    if (stepEnd <= piece.xIn + EPSILON_IN || step.xIn >= end - EPSILON_IN)
      return [step];
    const kept: Step[] = [];
    if (step.xIn < piece.xIn - EPSILON_IN)
      kept.push({ ...step, widthIn: piece.xIn - step.xIn });
    if (stepEnd > end + EPSILON_IN)
      kept.push({ ...step, widthIn: stepEnd - end, xIn: end });

    return kept;
  });

  return [...next, piece]
    .sort((left, right) => left.xIn - right.xIn)
    .reduce<Step[]>((merged, step) => {
      const last = merged.at(-1);
      if (last && Math.abs(last.yIn - step.yIn) < EPSILON_IN)
        merged[merged.length - 1] = {
          ...last,
          widthIn: last.widthIn + step.widthIn,
        };
      else merged.push(step);

      return merged;
    }, []);
};

const area = (design: GangSheetDesign) => design.widthIn * design.heightIn;
const longest = (design: GangSheetDesign) =>
  Math.max(design.widthIn, design.heightIn);

/** What goes down first. No single order wins on every mix of sizes. */
const ORDERS: ((left: GangSheetDesign, right: GangSheetDesign) => number)[] = [
  (left, right) => longest(right) - longest(left) || area(right) - area(left),
  (left, right) => area(right) - area(left) || longest(right) - longest(left),
  (left, right) => right.heightIn - left.heightIn || area(right) - area(left),
  (left, right) => right.widthIn - left.widthIn || area(right) - area(left),
];

const layOut = (
  pieces: Piece[],
  rotate: boolean,
  { filmWidthIn = DEFAULT_FILM_WIDTH_IN, ...options }: GangSheetOptions,
): GangSheetLayout => {
  const gapIn = Math.max(0, options.gapIn ?? DEFAULT_GAP_IN);
  const maxLengthIn = options.maxLengthIn ?? Infinity;
  // A gap follows every piece, and the last one across may hang off the edge.
  const rollIn = filmWidthIn + gapIn;
  let steps: Step[] = [{ widthIn: rollIn, xIn: 0, yIn: 0 }];
  let printedArea = 0;
  const layout: GangSheetLayout = {
    lengthIn: 0,
    placements: [],
    unplaced: [],
    utilization: 0,
  };

  pieces.forEach(({ copy, design }) => {
    const sizeOf = (rotated: boolean) =>
      rotated
        ? { heightIn: design.widthIn, widthIn: design.heightIn }
        : { heightIn: design.heightIn, widthIn: design.widthIn };
    let best: (Spot & { bottomIn: number }) | null = null;
    const turns =
      rotate && design.widthIn !== design.heightIn ? [false, true] : [false];
    for (const rotated of turns) {
      const size = sizeOf(rotated);
      for (let start = 0; start < steps.length; start += 1) {
        const spot = restingPlace(steps, start, size.widthIn + gapIn, rollIn);
        if (!spot) continue;
        const bottomIn = spot.yIn + size.heightIn;
        if (bottomIn > maxLengthIn + EPSILON_IN) continue;
        if (
          !best ||
          bottomIn < best.bottomIn - EPSILON_IN ||
          (bottomIn < best.bottomIn + EPSILON_IN &&
            spot.yIn < best.yIn - EPSILON_IN)
        )
          best = { ...spot, bottomIn, rotated };
      }
    }
    if (!best) {
      layout.unplaced.push({ copy, designId: design.id });

      return;
    }
    const size = sizeOf(best.rotated);
    layout.placements.push({
      copy,
      designId: design.id,
      ...size,
      rotated: best.rotated,
      xIn: best.xIn,
      yIn: best.yIn,
    });
    layout.lengthIn = Math.max(layout.lengthIn, best.bottomIn);
    printedArea += size.widthIn * size.heightIn;
    steps = cover(steps, {
      widthIn: size.widthIn + gapIn,
      xIn: best.xIn,
      yIn: best.bottomIn + gapIn,
    });
  });
  if (layout.lengthIn > 0)
    layout.utilization = Math.min(
      1,
      printedArea / (layout.lengthIn * filmWidthIn),
    );

  return layout;
};

/**
 * Pack designs onto a roll, each at the spot that keeps the sheet shortest.
 * Several packing orders are tried and the shortest sheet wins. The same input
 * always gives the same sheet, so a server can lay out what a browser showed
 * and charge for the length they agree on.
 */
export const arrangeGangSheet = (
  designs: GangSheetDesign[],
  options: GangSheetOptions = {},
): GangSheetLayout => {
  const usable = designs.filter(
    (design) => design.widthIn > 0 && design.heightIn > 0,
  );
  const turns = (options.rotate ?? true) ? [true, false] : [false];

  return ORDERS.flatMap((order) => {
    const pieces = [...usable]
      .sort(
        (left, right) => order(left, right) || (left.id < right.id ? -1 : 1),
      )
      .flatMap((design) =>
        Array.from(
          { length: Math.max(0, Math.floor(design.copies)) },
          (_unused, copy): Piece => ({ copy, design }),
        ),
      );

    return turns.map((rotate) => layOut(pieces, rotate, options));
  }).reduce((best, layout) =>
    layout.unplaced.length < best.unplaced.length ||
    (layout.unplaced.length === best.unplaced.length &&
      layout.lengthIn < best.lengthIn - EPSILON_IN)
      ? layout
      : best,
  );
};
