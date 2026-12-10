// Map-match recorded GPS trips to directed road segments and measure per-segment travel times.
// Used by scripts/process-trips.ts; pure functions so scripts/test-trips.ts can test them.
import { projectLatLon } from '../src/lib/projection';
import { TRIP_LIMITS, type TripPoint } from '../src/lib/tripLog';
import type { Pt, Segment } from '../src/lib/types';

export const MATCH_SETTINGS = {
  /** Candidate segments must lie within this distance of a GPS point. */
  candidateRadiusM: 30,
  /** Point heading must be within this angle of the segment's local direction. */
  maxHeadingDiffDeg: 45,
  /** Heading from GPS is trusted above this speed; slower points use their neighbours' movement. */
  minHeadingSpeedMps: 2,
  /** Minimum movement between neighbours to derive a heading. */
  minHeadingMoveM: 8,
  minObservedSegmentM: 400,
  /** Points further apart in time split the trace; a segment cannot be measured across the gap. */
  maxPointGapS: 60,
  /** Entry/exit times are only interpolated between points at most this far apart in time. */
  maxBoundaryGapS: 30,
  /** How far a matched run may move backwards along a segment (GPS jitter at stops). */
  maxBackwardM: 25,
  /** Points to look back/ahead (unmatched noise) for a fix beyond the segment boundary. */
  boundarySearchPoints: 3,
  /** A boundary fix must be this close to the segment's end line. */
  maxBoundaryLateralM: 60,
  /** Segments whose end and start are this close are treated as connected. */
  connectRadiusM: 50,
  /** Path-length de-jitter: a position only counts once it is this far from the last counted one. */
  dejitterM: 10,
  lengthTolerance: 0.2,
} as const;

export interface MatchableSegment {
  segment: Segment;
  /** Projected polyline in metres (same projection as src/lib/projection.ts), start to end. */
  geometry: Pt[];
}

interface IndexedSegment extends MatchableSegment {
  cumulative: number[];
  lengthM: number;
  successors: Set<number>;
}

export interface SegmentIndex {
  segments: IndexedSegment[];
  cellSize: number;
  cells: Map<string, Array<{ segment: number; edge: number }>>;
}

interface Projection {
  /** Distance along the segment; may be < 0 before its start or > length past its end. */
  s: number;
  /** Lateral distance to the (extended) polyline. */
  d: number;
  /** Bearing of the local polyline edge, degrees clockwise from north. */
  bearing: number;
}

interface Candidate extends Projection {
  segment: number;
  headingDiff: number | null;
}

interface UsedPoint {
  tMs: number;
  p: Pt;
  heading: number | null;
}

export interface SegmentTraversal {
  segment: Segment;
  entryMs: number;
  exitMs: number;
  travelS: number;
  matchedLengthM: number;
  lengthOk: boolean;
}

export interface SkippedTraversal {
  segmentId: string;
  reason: string;
}

export interface TripMatchResult {
  totalPoints: number;
  ignoredInaccurate: number;
  usedPoints: number;
  matchedPoints: number;
  matchedKm: number;
  /** Matched segment id per used point (null = unmatched), in time order. */
  assignment: Array<string | null>;
  traversals: SegmentTraversal[];
  skipped: SkippedTraversal[];
}

const keyOf = (cx: number, cy: number) => `${cx}:${cy}`;

function bearingOf(a: Pt, b: Pt): number {
  return (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180 / Math.PI + 360) % 360;
}

function angleDiff(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function dist(a: Pt, b: Pt): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

export function buildSegmentIndex(items: MatchableSegment[], cellSize = 100): SegmentIndex {
  const segments: IndexedSegment[] = items.map((item) => {
    const cumulative = [0];
    for (let index = 1; index < item.geometry.length; index += 1) {
      cumulative.push(cumulative[index - 1]! + dist(item.geometry[index - 1]!, item.geometry[index]!));
    }
    return { ...item, cumulative, lengthM: cumulative[cumulative.length - 1]!, successors: new Set<number>() };
  });
  const cells = new Map<string, Array<{ segment: number; edge: number }>>();
  const pad = MATCH_SETTINGS.candidateRadiusM;
  segments.forEach((segment, segmentIndex) => {
    for (let edge = 0; edge < segment.geometry.length - 1; edge += 1) {
      const a = segment.geometry[edge]!;
      const b = segment.geometry[edge + 1]!;
      const minX = Math.floor((Math.min(a[0], b[0]) - pad) / cellSize);
      const maxX = Math.floor((Math.max(a[0], b[0]) + pad) / cellSize);
      const minY = Math.floor((Math.min(a[1], b[1]) - pad) / cellSize);
      const maxY = Math.floor((Math.max(a[1], b[1]) + pad) / cellSize);
      for (let cx = minX; cx <= maxX; cx += 1) {
        for (let cy = minY; cy <= maxY; cy += 1) {
          const key = keyOf(cx, cy);
          const list = cells.get(key) ?? [];
          list.push({ segment: segmentIndex, edge });
          cells.set(key, list);
        }
      }
    }
  });
  segments.forEach((from) => {
    const end = from.geometry[from.geometry.length - 1]!;
    segments.forEach((to, toIndex) => {
      if (to !== from && dist(end, to.geometry[0]!) <= MATCH_SETTINGS.connectRadiusM) from.successors.add(toIndex);
    });
  });
  return { segments, cellSize, cells };
}

function projectOnEdge(segment: IndexedSegment, edge: number, p: Pt, extend: boolean): Projection & { t: number } {
  const a = segment.geometry[edge]!;
  const b = segment.geometry[edge + 1]!;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lengthSq = dx * dx + dy * dy;
  const rawT = lengthSq > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSq : 0;
  const t = extend ? rawT : Math.max(0, Math.min(1, rawT));
  const foot: Pt = [a[0] + dx * t, a[1] + dy * t];
  const edgeLength = Math.sqrt(lengthSq);
  return { s: segment.cumulative[edge]! + t * edgeLength, d: dist(p, foot), bearing: bearingOf(a, b), t: rawT };
}

/** Nearest projection onto the polyline; positions before the start or past the end extend the end edges. */
function projectExtended(segment: IndexedSegment, p: Pt): Projection {
  let best: (Projection & { t: number; edge: number }) | null = null;
  for (let edge = 0; edge < segment.geometry.length - 1; edge += 1) {
    const projection = projectOnEdge(segment, edge, p, false);
    if (!best || projection.d < best.d) best = { ...projection, edge };
  }
  if (!best) return { s: 0, d: Infinity, bearing: 0 };
  const lastEdge = segment.geometry.length - 2;
  if ((best.edge === 0 && best.t < 0) || (best.edge === lastEdge && best.t > 1)) {
    const extended = projectOnEdge(segment, best.edge, p, true);
    return { s: extended.s, d: extended.d, bearing: extended.bearing };
  }
  return { s: best.s, d: best.d, bearing: best.bearing };
}

function candidatesFor(index: SegmentIndex, point: UsedPoint): Candidate[] {
  const cx = Math.floor(point.p[0] / index.cellSize);
  const cy = Math.floor(point.p[1] / index.cellSize);
  const bySegment = new Map<number, Candidate>();
  for (const entry of index.cells.get(keyOf(cx, cy)) ?? []) {
    const segment = index.segments[entry.segment]!;
    const projection = projectOnEdge(segment, entry.edge, point.p, false);
    if (projection.d > MATCH_SETTINGS.candidateRadiusM) continue;
    const existing = bySegment.get(entry.segment);
    if (existing && existing.d <= projection.d) continue;
    const headingDiff = point.heading === null ? null : angleDiff(point.heading, projection.bearing);
    bySegment.set(entry.segment, { s: projection.s, d: projection.d, bearing: projection.bearing, segment: entry.segment, headingDiff });
  }
  return [...bySegment.values()].filter((candidate) =>
    candidate.headingDiff === null || candidate.headingDiff <= MATCH_SETTINGS.maxHeadingDiffDeg,
  );
}

/** GPS heading when moving; otherwise the direction of movement between neighbouring points. */
function pointHeadings(points: Array<{ tMs: number; p: Pt; speed: number | null; heading: number | null }>): Array<number | null> {
  return points.map((point, index) => {
    if (point.heading !== null && point.speed !== null && point.speed >= MATCH_SETTINGS.minHeadingSpeedMps) return point.heading;
    const before = points[index - 1] ?? point;
    const after = points[index + 1] ?? point;
    if (dist(before.p, after.p) < MATCH_SETTINGS.minHeadingMoveM) return null;
    return bearingOf(before.p, after.p);
  });
}

const UNMATCHED_COST = 4;
const LEAVE_OR_JOIN_COST = 1;
const JUMP_COST = 8;
const BACKWARD_COST = 10;

function emissionCost(candidate: Candidate): number {
  return candidate.d / 10 + (candidate.headingDiff === null ? 0.5 : candidate.headingDiff / MATCH_SETTINGS.maxHeadingDiffDeg);
}

function transitionCost(index: SegmentIndex, from: Candidate | null, to: Candidate | null): number {
  if (!from && !to) return 0;
  if (!from || !to) return LEAVE_OR_JOIN_COST;
  if (from.segment === to.segment) return from.s - to.s > MATCH_SETTINGS.maxBackwardM ? BACKWARD_COST : 0;
  const fromSegment = index.segments[from.segment]!;
  if (fromSegment.successors.has(to.segment)) {
    // Cheapest when the switch happens near the end of one segment and the start of the next.
    return 1 + (Math.max(0, fromSegment.lengthM - from.s) + Math.max(0, to.s)) / 100;
  }
  return JUMP_COST;
}

/** Viterbi decode: best segment (or unmatched) per point, favouring continuity. */
function decode(index: SegmentIndex, candidates: Candidate[][]): Array<Candidate | null> {
  if (!candidates.length) return [];
  type Cell = { state: Candidate | null; cost: number; back: number };
  const layers: Cell[][] = [];
  candidates.forEach((options, pointIndex) => {
    const states: Array<Candidate | null> = [null, ...options];
    const previous = layers[pointIndex - 1];
    layers.push(states.map((state) => {
      const emit = state ? emissionCost(state) : UNMATCHED_COST;
      if (!previous) return { state, cost: emit, back: -1 };
      let best = { cost: Infinity, back: 0 };
      previous.forEach((cell, back) => {
        const cost = cell.cost + transitionCost(index, cell.state, state);
        if (cost < best.cost) best = { cost, back };
      });
      return { state, cost: best.cost + emit, back: best.back };
    }));
  });
  const last = layers[layers.length - 1]!;
  let pointer = last.reduce((bestIndex, cell, cellIndex) => cell.cost < last[bestIndex]!.cost ? cellIndex : bestIndex, 0);
  const path = new Array<Candidate | null>(layers.length);
  for (let layer = layers.length - 1; layer >= 0; layer -= 1) {
    const cell = layers[layer]![pointer]!;
    path[layer] = cell.state;
    pointer = cell.back;
  }
  return path;
}

function interpolate(a: number, b: number, fraction: number): number {
  return a + (b - a) * fraction;
}

/** Path length with stationary jitter removed: a position counts once it moves dejitterM from the last counted one. */
function dejitteredLength(positions: Pt[]): number {
  if (positions.length < 2) return 0;
  let anchor = positions[0]!;
  let total = 0;
  for (let index = 1; index < positions.length; index += 1) {
    const position = positions[index]!;
    const isLast = index === positions.length - 1;
    const step = dist(anchor, position);
    if (step >= MATCH_SETTINGS.dejitterM || isLast) {
      total += step;
      anchor = position;
    }
  }
  return total;
}

function measureRun(
  index: SegmentIndex,
  chunk: UsedPoint[],
  segmentIndex: number,
  firstMatched: number,
  lastMatched: number,
  states: Array<Candidate | null>,
): SegmentTraversal | SkippedTraversal {
  const indexed = index.segments[segmentIndex]!;
  const segment = indexed.segment;
  const skip = (reason: string): SkippedTraversal => ({ segmentId: segment.id, reason });
  if (segment.lengthM < MATCH_SETTINGS.minObservedSegmentM) return skip('short segment (<400 m)');

  // Travel order: matched positions along the segment must not move back more than GPS jitter.
  let furthest = -Infinity;
  for (let pointIndex = firstMatched; pointIndex <= lastMatched; pointIndex += 1) {
    const state = states[pointIndex];
    if (state?.segment !== segmentIndex) continue;
    if (furthest - state.s > MATCH_SETTINGS.maxBackwardM) return skip('not traversed in order (moved backwards)');
    furthest = Math.max(furthest, state.s);
  }

  const projections = chunk.map((point) => projectExtended(indexed, point.p));
  const searchFrom = Math.max(0, firstMatched - MATCH_SETTINGS.boundarySearchPoints);
  // Entry: a consecutive pair of fixes that crosses the segment start (s <= 0, then s > 0).
  let before = -1;
  for (let pointIndex = Math.min(firstMatched, chunk.length - 2); pointIndex >= searchFrom; pointIndex -= 1) {
    if (projections[pointIndex]!.s <= 0 && projections[pointIndex + 1]!.s > 0) {
      before = pointIndex;
      break;
    }
  }
  if (before === -1) return skip(firstMatched === 0 ? 'trace starts inside the segment' : 'entered mid-segment (no fix before its start)');
  // Exit: a consecutive pair of fixes that crosses the segment end (s < length, then s >= length).
  const searchTo = Math.min(chunk.length - 1, lastMatched + MATCH_SETTINGS.boundarySearchPoints);
  let after = -1;
  for (let pointIndex = Math.max(lastMatched, 1); pointIndex <= searchTo; pointIndex += 1) {
    if (projections[pointIndex]!.s >= indexed.lengthM && projections[pointIndex - 1]!.s < indexed.lengthM) {
      after = pointIndex;
      break;
    }
  }
  if (after === -1) return skip(lastMatched === chunk.length - 1 ? 'trace ends inside the segment' : 'left mid-segment (no fix past its end)');
  if (after <= before + 1) return skip('too few fixes on the segment');

  const entryA = projections[before]!;
  const entryB = projections[before + 1]!;
  const exitA = projections[after - 1]!;
  const exitB = projections[after]!;
  if (entryA.d > MATCH_SETTINGS.maxBoundaryLateralM || exitB.d > MATCH_SETTINGS.maxBoundaryLateralM) {
    return skip('boundary fix too far from the road');
  }
  const pointBefore = chunk[before]!;
  const pointAfter = chunk[after]!;
  if ((chunk[before + 1]!.tMs - pointBefore.tMs) / 1000 > MATCH_SETTINGS.maxBoundaryGapS ||
    (pointAfter.tMs - chunk[after - 1]!.tMs) / 1000 > MATCH_SETTINGS.maxBoundaryGapS) {
    return skip('GPS gap at a segment boundary');
  }
  if (entryB.s <= entryA.s || exitB.s <= exitA.s) return skip('boundary fixes not in travel order');

  // Linear interpolation of the time at which the trace crosses s = 0 and s = length.
  const entryFraction = (0 - entryA.s) / (entryB.s - entryA.s);
  const exitFraction = (indexed.lengthM - exitA.s) / (exitB.s - exitA.s);
  const entryMs = interpolate(pointBefore.tMs, chunk[before + 1]!.tMs, entryFraction);
  const exitMs = interpolate(chunk[after - 1]!.tMs, pointAfter.tMs, exitFraction);
  if (!(exitMs > entryMs)) return skip('non-positive travel time');

  const entryPosition: Pt = [
    interpolate(pointBefore.p[0], chunk[before + 1]!.p[0], entryFraction),
    interpolate(pointBefore.p[1], chunk[before + 1]!.p[1], entryFraction),
  ];
  const exitPosition: Pt = [
    interpolate(chunk[after - 1]!.p[0], pointAfter.p[0], exitFraction),
    interpolate(chunk[after - 1]!.p[1], pointAfter.p[1], exitFraction),
  ];
  const matchedLengthM = dejitteredLength([
    entryPosition,
    ...chunk.slice(before + 1, after).map((point) => point.p),
    exitPosition,
  ]);
  return {
    segment,
    entryMs,
    exitMs,
    travelS: (exitMs - entryMs) / 1000,
    matchedLengthM,
    lengthOk: Math.abs(matchedLengthM / segment.lengthM - 1) <= MATCH_SETTINGS.lengthTolerance,
  };
}

/** Map-match one trip and measure every segment it fully traversed. */
export function matchTrip(points: TripPoint[], index: SegmentIndex): TripMatchResult {
  const sorted = [...points]
    .map((point) => ({ ...point, tMs: Date.parse(point.t) }))
    .filter((point) => Number.isFinite(point.tMs))
    .sort((a, b) => a.tMs - b.tMs);
  const accurate = sorted.filter((point) => point.accuracy <= TRIP_LIMITS.maxAccuracyM);
  const deduped = accurate.filter((point, pointIndex) => pointIndex === 0 || point.tMs !== accurate[pointIndex - 1]!.tMs);
  const projected = deduped.map((point) => ({
    tMs: point.tMs,
    p: projectLatLon(point.lat, point.lon),
    speed: point.speed,
    heading: point.heading,
  }));
  const headings = pointHeadings(projected);
  const used: UsedPoint[] = projected.map((point, pointIndex) => ({ tMs: point.tMs, p: point.p, heading: headings[pointIndex]! }));

  // Split at long gaps (screen off, tunnel): no segment is measured across one.
  const chunks: UsedPoint[][] = [];
  for (const point of used) {
    const chunk = chunks[chunks.length - 1];
    const previous = chunk?.[chunk.length - 1];
    if (!chunk || !previous || (point.tMs - previous.tMs) / 1000 > MATCH_SETTINGS.maxPointGapS) chunks.push([point]);
    else chunk.push(point);
  }

  const assignment: Array<string | null> = [];
  const traversals: SegmentTraversal[] = [];
  const skipped: SkippedTraversal[] = [];
  let matchedPoints = 0;
  let matchedM = 0;
  for (const chunk of chunks) {
    const states = decode(index, chunk.map((point) => candidatesFor(index, point)));
    states.forEach((state, pointIndex) => {
      assignment.push(state ? index.segments[state.segment]!.segment.id : null);
      if (!state) return;
      matchedPoints += 1;
      const previous = states[pointIndex - 1];
      if (previous) matchedM += dist(chunk[pointIndex - 1]!.p, chunk[pointIndex]!.p);
    });

    // Runs: consecutive points on one segment, tolerating unmatched points in between.
    let runSegment: number | null = null;
    let runFirst = -1;
    let runLast = -1;
    const closeRun = () => {
      if (runSegment === null) return;
      const result = measureRun(index, chunk, runSegment, runFirst, runLast, states);
      if ('reason' in result) skipped.push(result);
      else traversals.push(result);
      runSegment = null;
    };
    states.forEach((state, pointIndex) => {
      if (!state) return;
      if (state.segment !== runSegment) {
        closeRun();
        runSegment = state.segment;
        runFirst = pointIndex;
      }
      runLast = pointIndex;
    });
    closeRun();
  }

  return {
    totalPoints: points.length,
    ignoredInaccurate: sorted.length - accurate.length,
    usedPoints: used.length,
    matchedPoints,
    matchedKm: matchedM / 1000,
    assignment,
    traversals,
    skipped,
  };
}
