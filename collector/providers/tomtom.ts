import type { RouteLegGroup } from '../chains';
import { fetchJson, FetchJsonError } from '../http';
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
  verbose = false,
): Promise<RouteResult> {
  const first = groups[0];
  if (!first || groups.length === 0) throw new Error('Cannot route an empty segment group.');

  const locationPath = [
    `${first.fromLatLon[0]},${first.fromLatLon[1]}`,
    ...groups.map((group) => `${group.toLatLon[0]},${group.toLatLon[1]}`),
  ].join(':');

  const url = new URL(`${TOMTOM_ROUTE_URL}/${locationPath}/json`);
  url.searchParams.set('traffic', 'true');
  url.searchParams.set('computeTravelTimeFor', 'all');
  url.searchParams.set('routeType', 'fastest');
  url.searchParams.set('travelMode', 'car');
  url.searchParams.set('sectionType', 'traffic');
  url.searchParams.set('minDeviationDistance', '0');
  url.searchParams.set('key', apiKey);

  const requestUrl = url.toString();
  const requestBody = JSON.stringify({ supportingPoints });
  const requestBodySize = Buffer.byteLength(requestBody);

  let attempts = 0;
  let lastError: FetchJsonError | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!reserveRequest()) throw new TomTomRequestError('TomTom request budget exhausted.', attempts);
    attempts += 1;
    const requestedAt = new Date().toISOString();
    console.log(
      `TomTom request: waypoints=${groups.length + 1}, supportingPoints=${supportingPoints.length}, ` +
      `URL length=${requestUrl.length}, body=${requestBodySize} bytes`,
    );
    if (requestUrl.length > 4000) console.warn(`Warning: TomTom URL is ${requestUrl.length} characters (over 4000).`);
    if (requestBodySize > 1_000_000) console.warn(`Warning: TomTom body is ${requestBodySize} bytes (over 1 MB).`);
    try {
      const data = await fetchJson('tomtom', url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: requestBody,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const legs = readLegs(data, groups.length);
      const summary = legs.reduce(
        (total, leg) => ({
          lengthMeters: total.lengthMeters + leg.lengthMeters,
          travelTimeSeconds: total.travelTimeSeconds + leg.travelTimeSeconds,
        }),
        { lengthMeters: 0, travelTimeSeconds: 0 },
      );
      if (verbose) {
        console.log(
          `TomTom response summary: legs=${legs.length}, total length=${summary.lengthMeters.toFixed(1)} m, ` +
          `total travelTimeInSeconds=${summary.travelTimeSeconds}`,
        );
      }
      return {
        legs,
        attempts,
        observedAt: requestedAt,
        summary: {
          legsCount: legs.length,
          totalLengthMeters: summary.lengthMeters,
          totalTravelTimeSeconds: summary.travelTimeSeconds,
        },
      };
    } catch (error) {
      if (!(error instanceof FetchJsonError)) {
        throw new TomTomRequestError(
          error instanceof Error ? error.message : 'TomTom returned an invalid route.',
          attempts,
        );
      }
      lastError = error;
      if ((error.status === null || error.status === 429 || error.status >= 500) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        continue;
      }
      throw new TomTomRequestError(error.message, attempts);
    }
  }
  throw new TomTomRequestError(lastError?.message ?? 'TomTom request failed after retries.', attempts);
}
