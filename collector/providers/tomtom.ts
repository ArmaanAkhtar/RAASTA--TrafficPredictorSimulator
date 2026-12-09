import type { RouteLegGroup } from '../chains';
import type { RouteResult } from './fake';

const TOMTOM_ROUTE_URL = 'https://api.tomtom.com/routing/1/calculateRoute';
const REQUEST_TIMEOUT_MS = 20_000;

interface TomTomSummary {
  travelTimeInSeconds?: unknown;
  noTrafficTravelTimeInSeconds?: unknown;
  trafficDelayInSeconds?: unknown;
  lengthInMeters?: unknown;
}

interface TomTomResponse {
  routes?: Array<{ legs?: Array<{ summary?: TomTomSummary }> }>;
}

export class TomTomRequestError extends Error {
  constructor(message: string, readonly attempts: number) {
    super(message);
    this.name = 'TomTomRequestError';
  }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readLegs(data: unknown, expectedCount: number): RouteResult['legs'] {
  if (typeof data !== 'object' || data === null) throw new Error('TomTom returned an invalid response.');
  const response = data as TomTomResponse;
  const legs = response.routes?.[0]?.legs;
  if (!Array.isArray(legs) || legs.length !== expectedCount) {
    throw new Error(`TomTom returned ${legs?.length ?? 0} legs; expected ${expectedCount}.`);
  }
  return legs.map((leg, index) => {
    const summary = leg.summary;
    const travelTimeSeconds = finiteNumber(summary?.travelTimeInSeconds);
    const lengthMeters = finiteNumber(summary?.lengthInMeters);
    if (travelTimeSeconds === null || lengthMeters === null) {
      throw new Error(`TomTom leg ${index + 1} is missing travel time or length.`);
    }
    return {
      travelTimeSeconds,
      noTrafficSeconds: finiteNumber(summary?.noTrafficTravelTimeInSeconds),
      trafficDelaySeconds: finiteNumber(summary?.trafficDelayInSeconds),
      lengthMeters,
    };
  });
}

export async function fetchTomTomRoute(
  groups: RouteLegGroup[],
  supportingPoints: Array<{ latitude: number; longitude: number }>,
  apiKey: string,
  reserveRequest: () => boolean,
): Promise<RouteResult> {
  const first = groups[0]?.segments[0];
  if (!first || groups.length === 0) throw new Error('Cannot route an empty segment group.');

  const locationPath = [
    `${first.fromLatLon[0]},${first.fromLatLon[1]}`,
    ...groups.map((group) => {
      const segment = group.segments[group.segments.length - 1]!;
      return `${segment.toLatLon[0]},${segment.toLatLon[1]}`;
    }),
  ].join(':');

  const url = new URL(`${TOMTOM_ROUTE_URL}/${locationPath}/json`);
  url.searchParams.set('traffic', 'true');
  url.searchParams.set('computeTravelTimeFor', 'all');
  url.searchParams.set('routeType', 'fastest');
  url.searchParams.set('travelMode', 'car');
  url.searchParams.set('sectionType', 'traffic');
  url.searchParams.set('minDeviationDistance', '0');
  url.searchParams.set('key', apiKey);

  let attempts = 0;
  let lastStatus: number | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!reserveRequest()) throw new TomTomRequestError('TomTom request budget exhausted.', attempts);
    attempts += 1;
    const requestedAt = new Date().toISOString();
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ supportingPoints }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        continue;
      }
      throw new TomTomRequestError('TomTom request failed after timeout or network error.', attempts);
    }

    if (response.ok) {
      try {
        return {
          legs: readLegs(await response.json() as unknown, groups.length),
          attempts,
          observedAt: requestedAt,
        };
      } catch (error) {
        throw new TomTomRequestError(
          error instanceof Error ? error.message : 'TomTom returned an invalid route.',
          attempts,
        );
      }
    }

    lastStatus = response.status;
    if (response.status !== 429 && response.status < 500) {
      throw new TomTomRequestError(`TomTom returned HTTP ${response.status}.`, attempts);
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
  }
  throw new TomTomRequestError(`TomTom returned HTTP ${lastStatus ?? 'error'} after retries.`, attempts);
}
