import type { Segment } from '../src/lib/types';

const CONNECTION_TOLERANCE_M = 1;
const MIN_OBSERVATION_LENGTH_M = 400;

export interface RoadChain {
  roadId: string;
  roadName: string;
  dir: Segment['dir'];
  segments: Segment[];
}

export interface RouteLegGroup {
  segments: Segment[];
  recordSegment: Segment | null;
}

function distance(a: readonly number[], b: readonly number[]): number {
  return Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0));
}

function connects(a: Segment, b: Segment): boolean {
  return distance(a.to, b.from) <= CONNECTION_TOLERANCE_M;
}

function turnDifference(a: Segment, b: Segment): number {
  const aHeading = Math.atan2(a.to[1] - a.from[1], a.to[0] - a.from[0]);
  const bHeading = Math.atan2(b.to[1] - b.from[1], b.to[0] - b.from[0]);
  return Math.abs(Math.atan2(Math.sin(bHeading - aHeading), Math.cos(bHeading - aHeading)));
}

function segmentOrder(a: Segment, b: Segment): number {
  return a.id.localeCompare(b.id);
}

/** Split each road/direction into connected, deterministic end-to-start chains. */
export function buildChains(segments: Segment[]): RoadChain[] {
  const byRoadDirection = new Map<string, Segment[]>();
  for (const segment of segments) {
    const key = `${segment.roadId}\u0000${segment.dir}`;
    const list = byRoadDirection.get(key) ?? [];
    list.push(segment);
    byRoadDirection.set(key, list);
  }

  const chains: RoadChain[] = [];
  for (const candidates of byRoadDirection.values()) {
    const remaining = new Set(candidates);
    while (remaining.size > 0) {
      const starts = [...remaining].filter((candidate) =>
        ![...remaining].some((other) => other !== candidate && connects(other, candidate)),
      ).sort(segmentOrder);
      const start = starts[0] ?? [...remaining].sort(segmentOrder)[0];
      if (!start) break;

      const chainSegments: Segment[] = [];
      let current: Segment | undefined = start;
      while (current && remaining.has(current)) {
        chainSegments.push(current);
        remaining.delete(current);
        const previous = chainSegments[chainSegments.length - 1]!;
        current = [...remaining]
          .filter((candidate) => connects(previous, candidate))
          .sort((a, b) => turnDifference(previous, a) - turnDifference(previous, b) || segmentOrder(a, b))[0];
      }
      chains.push({
        roadId: start.roadId,
        roadName: start.roadName,
        dir: start.dir,
        segments: chainSegments,
      });
    }
  }

  return chains.sort((a, b) =>
    a.roadName.localeCompare(b.roadName) || a.dir.localeCompare(b.dir) ||
    (a.segments[0]?.id ?? '').localeCompare(b.segments[0]?.id ?? ''),
  );
}

/**
 * Short segments are absorbed into an adjacent leg without an internal waypoint.
 * The combined leg is unobserved, so its travel time is never misattributed to
 * either the short segment or its neighbouring segment.
 */
export function groupChainSegments(segments: Segment[]): RouteLegGroup[] {
  const groups: RouteLegGroup[] = [];
  for (const segment of segments) {
    if (segment.lengthM < MIN_OBSERVATION_LENGTH_M) {
      const previous = groups[groups.length - 1];
      if (previous?.recordSegment) {
        previous.segments.push(segment);
        previous.recordSegment = null;
      } else if (previous && (previous.segments[previous.segments.length - 1]?.lengthM ?? 0) < MIN_OBSERVATION_LENGTH_M) {
        previous.segments.push(segment);
      } else {
        groups.push({ segments: [segment], recordSegment: null });
      }
      continue;
    }

    const previous = groups[groups.length - 1];
    if (previous && previous.recordSegment === null &&
      previous.segments.every((item) => item.lengthM < MIN_OBSERVATION_LENGTH_M)) {
      previous.segments.push(segment);
    } else {
      groups.push({ segments: [segment], recordSegment: segment });
    }
  }
  return groups;
}

/** Each URL has at most 150 waypoints, yielding at most 149 route legs. */
export function splitLegGroups(groups: RouteLegGroup[], maxWaypoints = 150): RouteLegGroup[][] {
  if (!Number.isInteger(maxWaypoints) || maxWaypoints < 2) {
    throw new Error('A route request needs at least two waypoints.');
  }
  const legsPerRequest = maxWaypoints - 1;
  const chunks: RouteLegGroup[][] = [];
  for (let start = 0; start < groups.length; start += legsPerRequest) {
    chunks.push(groups.slice(start, start + legsPerRequest));
  }
  return chunks;
}
