import type { RouteLegGroup } from './chains';
import { thinPoints, toLatLon } from './geometry';
import type { Pt, Segment } from '../src/lib/types';

/** TomTom allows more, but each request is capped at 150 locations (149 legs). */
export const MAX_ROUTE_LOCATIONS = 150;
export const LENGTH_TOLERANCE = 0.2;

export interface LatLon {
  latitude: number;
  longitude: number;
}

/** One TomTom leg: a segment (observed when >= 400 m) or an unobserved connector between segments. */
export interface RouteLeg {
  /** Segment that receives an observation row; null for short segments and connectors. */
  segment: Segment | null;
  label: string;
  from: LatLon;
  to: LatLon;
  expectedLengthM: number;
  /** Leg geometry thinned to ~50 m, starting exactly at `from` and ending exactly at `to`. */
  supportingPoints: LatLon[];
}

export interface LegSummary {
  travelTimeSeconds: number;
  noTrafficTravelTimeSeconds: number | null;
  trafficDelaySeconds: number | null;
  lengthMeters: number;
}

export interface RouteResult {
  legs: LegSummary[];
  attempts: number;
  observedAt: string;
}

export type RequestMode = 'per-leg' | 'per-segment';

export interface ObservationRow {
  segment_id: string;
  observed_at: string;
  run_id: number | null;
  travel_s: number;
  no_traffic_s: number | null;
  traffic_delay_s: number | null;
  leg_length_m: number;
  length_ok: boolean;
}

function latLon([latitude, longitude]: readonly [number, number]): LatLon {
  return { latitude, longitude };
}

export function sameLatLon(a: LatLon, b: LatLon): boolean {
  return a.latitude === b.latitude && a.longitude === b.longitude;
}

/**
 * Turn chain groups into consecutive TomTom legs. Leg i ends exactly where leg i + 1 starts,
 * so the URL locations are the segment boundaries and every segment is one leg.
 */
export function buildRouteLegs(
  groups: RouteLegGroup[],
  geometryForSegment: (segment: Segment) => Pt[],
): RouteLeg[] {
  const first = groups[0];
  if (!first) return [];
  let from = latLon(first.fromLatLon);
  return groups.map((group) => {
    const to = latLon(group.toLatLon);
    const geometry = group.segments.length ? group.segments.flatMap(geometryForSegment) : group.geometry;
    const interior = geometry.length > 2 ? thinPoints(geometry).slice(1, -1).map(toLatLon) : [];
    const supportingPoints = [from, ...interior, to].filter((point, index, points) =>
      index === 0 || index === points.length - 1 || !sameLatLon(point, points[index - 1]!),
    );
    const leg: RouteLeg = {
      segment: group.recordSegment,
      label: group.segments.length
        ? group.segments.map((segment) => segment.id).join('+')
        : `connector:${group.fromLatLon.join(',')}->${group.toLatLon.join(',')}`,
      from,
      to,
      expectedLengthM: group.lengthM,
      supportingPoints,
    };
    from = to;
    return leg;
  });
}

/** Split consecutive legs into requests of at most `maxLocations` URL locations each. */
export function splitLegsIntoRequests(legs: RouteLeg[], maxLocations = MAX_ROUTE_LOCATIONS): RouteLeg[][] {
  if (maxLocations < 2) throw new Error('A route request needs at least two locations.');
  const maxLegs = maxLocations - 1;
  const requests: RouteLeg[][] = [];
  for (let start = 0; start < legs.length; start += maxLegs) requests.push(legs.slice(start, start + maxLegs));
  return requests;
}

export function routeLocations(legs: RouteLeg[]): LatLon[] {
  const last = legs[legs.length - 1];
  return last ? [...legs.map((leg) => leg.from), last.to] : [];
}

/** Map TomTom leg i to requested leg i. Short segments and connectors produce no row. */
export function observationRowsForLegs(
  legs: RouteLeg[],
  summaries: LegSummary[],
  observedAt: string,
  runId: number | null,
): ObservationRow[] {
  if (summaries.length !== legs.length) {
    throw new Error(
      `TomTom returned ${summaries.length} leg(s) for ${legs.length} requested leg(s); ` +
      'legs cannot be matched to segments, so no observations were recorded for this request.',
    );
  }
  const rows: ObservationRow[] = [];
  legs.forEach((leg, index) => {
    const segment = leg.segment;
    const summary = summaries[index]!;
    if (!segment) return;
    rows.push({
      segment_id: segment.id,
      observed_at: observedAt,
      run_id: runId,
      travel_s: summary.travelTimeSeconds,
      no_traffic_s: summary.noTrafficTravelTimeSeconds,
      traffic_delay_s: summary.trafficDelaySeconds,
      leg_length_m: summary.lengthMeters,
      length_ok: Math.abs(summary.lengthMeters / segment.lengthM - 1) <= LENGTH_TOLERANCE,
    });
  });
  return rows;
}

export interface RouteJob {
  chainIndex: number;
  label: string;
  mode: RequestMode;
  legs: RouteLeg[];
}

export interface JobResult {
  mode: RequestMode;
  legs: RouteLeg[];
  result: RouteResult;
}

export interface JobOutcome {
  job: RouteJob;
  results: JobResult[];
  /** Failed requests (not counting a per-leg rejection that was handled by the fallback). */
  errors: string[];
  /** Observed segments that were not requested because the request budget ran out. */
  budgetSkipped: string[];
  perLegRejection?: string;
  requestsAttempted: number;
}

export interface FallbackState {
  /** Set once TomTom rejects a per-leg request with HTTP 400; later jobs go straight to per-segment. */
  perLegRejected: string | null;
}

export class RouteRequestError extends Error {
  constructor(message: string, readonly status: number | null, readonly budgetExhausted = false) {
    super(message);
    this.name = 'RouteRequestError';
  }
}

type FetchRoute = (legs: RouteLeg[], mode: RequestMode) => Promise<RouteResult>;

/** Run one job; a per-leg HTTP 400 falls back to one request per observed segment. */
export async function executeRouteJob(job: RouteJob, fetchRoute: FetchRoute, state: FallbackState): Promise<JobOutcome> {
  const outcome: JobOutcome = { job, results: [], errors: [], budgetSkipped: [], requestsAttempted: 0 };
  /** Returns the failure, or null after recording a successful request. */
  const request = async (legs: RouteLeg[], mode: RequestMode, context: string): Promise<RouteRequestError | null> => {
    let failure: RouteRequestError;
    try {
      const result = await fetchRoute(legs, mode);
      if (result.legs.length === legs.length) {
        outcome.requestsAttempted += 1;
        outcome.results.push({ mode, legs, result });
        return null;
      }
      failure = new RouteRequestError(
        `TomTom returned ${result.legs.length} leg(s) for ${legs.length} requested leg(s); legs cannot be matched to segments.`,
        null,
      );
    } catch (error) {
      failure = error instanceof RouteRequestError
        ? error
        : new RouteRequestError(error instanceof Error ? error.message : 'TomTom route request failed.', null);
    }
    if (failure.budgetExhausted) {
      outcome.budgetSkipped.push(...legs.flatMap((leg) => leg.segment ? [leg.segment.id] : []));
      return failure;
    }
    outcome.requestsAttempted += 1;
    // A per-leg HTTP 400 is handled by the per-segment fallback, so it is not a failure.
    if (!(mode === 'per-leg' && failure.status === 400)) outcome.errors.push(`${context}: ${failure.message}`);
    return failure;
  };

  if (job.mode === 'per-leg' && state.perLegRejected === null) {
    const failure = await request(job.legs, 'per-leg', job.label);
    if (failure?.status !== 400) return outcome;
    outcome.perLegRejection = failure.message;
    state.perLegRejected ??= failure.message;
  }

  for (const leg of job.legs) {
    if (leg.segment) await request([leg], 'per-segment', `${job.label} ${leg.segment.id}`);
  }
  return outcome;
}
