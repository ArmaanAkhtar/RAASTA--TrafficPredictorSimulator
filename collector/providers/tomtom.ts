import type { RouteLegGroup } from '../chains';
import { fetchJson, FetchJsonError } from '../http';
import type { RouteProgressPoint } from '../progress';
import type { RouteResult } from './fake';

const TOMTOM_ROUTE_URL = 'https://api.tomtom.com/routing/1/calculateRoute';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_SUPPORTING_POINTS = 1000;

interface TomTomSummary {
  travelTimeInSeconds?: unknown;
  noTrafficTravelTimeInSeconds?: unknown;
  lengthInMeters?: unknown;
}

interface TomTomProgress {
  point?: { latitude?: unknown; longitude?: unknown };
  distanceInMeters?: unknown;
  travelTimeInSeconds?: unknown;
}

interface TomTomResponse {
  routes?: Array<{
    summary?: TomTomSummary;
    progress?: TomTomProgress[];
  }>;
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

function distanceMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const latitudeA = radians(a.latitude);
  const latitudeB = radians(b.latitude);
  const latitudeDelta = latitudeB - latitudeA;
  const longitudeDelta = radians(b.longitude - a.longitude);
  const haversine = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(latitudeA) * Math.cos(latitudeB) * Math.sin(longitudeDelta / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(haversine));
}

function thinSupportingPoints(
  points: Array<{ latitude: number; longitude: number }>,
): Array<{ latitude: number; longitude: number }> {
  if (points.length <= 2) return points;
  const thinned = [points[0]!];
  for (let index = 1; index < points.length - 1; index += 1) {
    if (distanceMeters(thinned[thinned.length - 1]!, points[index]!) >= 50) thinned.push(points[index]!);
  }
  const last = points[points.length - 1]!;
  if (distanceMeters(thinned[thinned.length - 1]!, last) > 0.1) thinned.push(last);
  return thinned;
}

function readRoute(data: unknown): {
  progress: RouteProgressPoint[];
  lengthMeters: number;
  travelTimeSeconds: number;
  noTrafficTravelTimeSeconds: number | null;
} {
  if (typeof data !== 'object' || data === null) throw new Error('TomTom returned an invalid response.');
  const response = data as TomTomResponse;
  const route = response.routes?.[0];
  if (!Array.isArray(route?.progress)) {
    throw new Error('TomTom response has no progress array; cannot split route travel times by segment.');
  }
  if (route.progress.length < 2) {
    throw new Error('TomTom response progress array has fewer than two route points.');
  }
  const progress = route.progress.map((entry, index): RouteProgressPoint => {
    const latitude = finiteNumber(entry.point?.latitude);
    const longitude = finiteNumber(entry.point?.longitude);
    const distanceInMeters = finiteNumber(entry.distanceInMeters);
    const travelTimeInSeconds = finiteNumber(entry.travelTimeInSeconds);
    if (latitude === null || longitude === null || distanceInMeters === null || travelTimeInSeconds === null) {
      throw new Error(`TomTom progress point ${index + 1} is missing coordinates, distance, or travel time.`);
    }
    return {
      point: { latitude, longitude },
      distanceInMeters,
      travelTimeInSeconds,
    };
  });
  const lengthMeters = finiteNumber(route.summary?.lengthInMeters);
  const travelTimeSeconds = finiteNumber(route.summary?.travelTimeInSeconds);
  if (lengthMeters === null || travelTimeSeconds === null) {
    throw new Error('TomTom route summary is missing total length or travel time.');
  }
  return {
    progress,
    lengthMeters,
    travelTimeSeconds,
    noTrafficTravelTimeSeconds: finiteNumber(route.summary?.noTrafficTravelTimeInSeconds),
  };
}

export async function fetchTomTomRoute(
  groups: RouteLegGroup[],
  supportingPoints: Array<{ latitude: number; longitude: number }>,
  apiKey: string,
  reserveRequest: () => boolean,
  diagnose = false,
): Promise<RouteResult> {
  const first = groups[0];
  const last = groups[groups.length - 1];
  if (!first || !last) throw new Error('Cannot route an empty segment group.');

  const locationPath = `${first.fromLatLon[0]},${first.fromLatLon[1]}:${last.toLatLon[0]},${last.toLatLon[1]}`;
  const url = new URL(`${TOMTOM_ROUTE_URL}/${locationPath}/json`);
  url.searchParams.set('traffic', 'true');
  url.searchParams.set('computeTravelTimeFor', 'all');
  url.searchParams.set('routeType', 'fastest');
  url.searchParams.set('travelMode', 'car');
  url.searchParams.set('sectionType', 'traffic');
  url.searchParams.set('minDeviationDistance', '0');
  url.searchParams.append('extendedRouteRepresentation', 'distance');
  url.searchParams.append('extendedRouteRepresentation', 'travelTime');
  url.searchParams.set('key', apiKey);

  const routePoints = thinSupportingPoints(supportingPoints);
  if (routePoints.length > MAX_SUPPORTING_POINTS) {
    console.warn(
      `Warning: TomTom supportingPoints has ${routePoints.length} points after ~50 m thinning ` +
      `(limit ${MAX_SUPPORTING_POINTS}).`,
    );
  }
  const requestUrl = url.toString();
  const requestBody = JSON.stringify({ supportingPoints: routePoints, minDeviationDistance: 0 });
  const requestBodySize = Buffer.byteLength(requestBody);

  let attempts = 0;
  let lastError: FetchJsonError | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!reserveRequest()) throw new TomTomRequestError('TomTom request budget exhausted.', attempts);
    attempts += 1;
    const requestedAt = new Date().toISOString();
    if (diagnose) {
      console.log(
        `TomTom request: waypoints=2, supportingPoints=${routePoints.length}, ` +
        `URL length=${requestUrl.length}, body=${requestBodySize} bytes`,
      );
    }
    if (requestUrl.length > 4000) console.warn(`Warning: TomTom URL is ${requestUrl.length} characters (over 4000).`);
    if (requestBodySize > 1_000_000) console.warn(`Warning: TomTom body is ${requestBodySize} bytes (over 1 MB).`);
    try {
      const data = await fetchJson('tomtom', url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: requestBody,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const route = readRoute(data);
      return {
        progress: route.progress,
        attempts,
        observedAt: requestedAt,
        summary: {
          legsCount: groups.length,
          totalLengthMeters: route.lengthMeters,
          totalTravelTimeSeconds: route.travelTimeSeconds,
          noTrafficTravelTimeSeconds: route.noTrafficTravelTimeSeconds,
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
