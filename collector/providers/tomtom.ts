import type { RouteLegGroup } from '../chains';
import { fetchJson, FetchJsonError } from '../http';
import type { RouteProgressPoint } from '../progress';
import type { RouteResult } from './fake';

const TOMTOM_ROUTE_URL = 'https://api.tomtom.com/routing/1/calculateRoute';
const MAX_SUPPORTING_POINTS = 1000;

interface TomTomSummary {
  travelTimeInSeconds?: unknown;
  noTrafficTravelTimeInSeconds?: unknown;
  lengthInMeters?: unknown;
}

interface TomTomProgressEntry {
  pointIndex?: unknown;
  distanceInMeters?: unknown;
  travelTimeInSeconds?: unknown;
}

interface TomTomRoutePoint {
  latitude?: unknown;
  longitude?: unknown;
}

interface TomTomRoute {
  summary?: TomTomSummary;
  legs?: Array<{ points?: TomTomRoutePoint[] }>;
  progress?: TomTomProgressEntry[];
}

interface TomTomResponse {
  routes?: TomTomRoute[];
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

function routeFromResponse(data: unknown): TomTomRoute {
  if (typeof data !== 'object' || data === null) throw new Error('TomTom returned an invalid response.');
  const route = (data as TomTomResponse).routes?.[0];
  if (!route) throw new Error('TomTom response has no routes[0] route.');
  return route;
}

function redactResponseValue(value: unknown, apiKey: string): unknown {
  if (typeof value === 'string') {
    const withKeyRemoved = apiKey ? value.split(apiKey).join('***') : value;
    return withKeyRemoved.replace(
      /((?:key|api[_-]?key|apikey|access[_-]?token|authorization)\s*[=:]\s*["']?)[^&\s,"'}]+/gi,
      '$1***',
    );
  }
  if (Array.isArray(value)) return value.map((item) => redactResponseValue(item, apiKey));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !/^(key|api[_-]?key|apikey|access[_-]?token|authorization)$/i.test(key))
      .map(([key, item]) => [key, redactResponseValue(item, apiKey)]),
  );
}

function logRouteResponse(data: unknown, apiKey: string): void {
  const route = routeFromResponse(data);
  const progress = Array.isArray(route.progress) ? route.progress : [];
  const routePointCount = route.legs?.reduce((count, leg) => count + (leg.points?.length ?? 0), 0) ?? 0;
  const safeProgress = redactResponseValue(progress.slice(0, 5), apiKey);
  console.log(
    `TomTom response structure: routeKeys=${JSON.stringify(Object.keys(route))}, ` +
    `progressEntries=${progress.length}, routePoints=${routePointCount}, ` +
    `firstProgressEntries=${JSON.stringify(safeProgress)}`,
  );
}

export function parseTomTomRoute(data: unknown): {
  progress: RouteProgressPoint[];
  lengthMeters: number;
  travelTimeSeconds: number;
  noTrafficTravelTimeSeconds: number | null;
} {
  const route = routeFromResponse(data);
  if (!Array.isArray(route.progress)) {
    throw new Error('TomTom response has no progress array; cannot split route travel times by segment.');
  }
  const routePoints = route.legs?.flatMap((leg) => leg.points ?? []) ?? [];
  if (routePoints.length < 2) {
    throw new Error('TomTom route has fewer than two geometry points in routes[0].legs[*].points.');
  }
  const lengthMeters = finiteNumber(route.summary?.lengthInMeters);
  const travelTimeSeconds = finiteNumber(route.summary?.travelTimeInSeconds);
  if (lengthMeters === null || travelTimeSeconds === null) {
    throw new Error('TomTom route summary is missing total length or travel time.');
  }
  const coordinates = routePoints.map((point, index) => {
    const latitude = finiteNumber(point.latitude);
    const longitude = finiteNumber(point.longitude);
    if (latitude === null || longitude === null) {
      throw new Error(`TomTom route geometry point ${index + 1} is missing latitude or longitude.`);
    }
    return { latitude, longitude };
  });

  const geometricDistances = [0];
  for (let index = 1; index < coordinates.length; index += 1) {
    geometricDistances.push(
      geometricDistances[index - 1]! + distanceMeters(coordinates[index - 1]!, coordinates[index]!),
    );
  }
  const geometricLength = geometricDistances[geometricDistances.length - 1]!;
  if (geometricLength <= 0 || lengthMeters < 0 || travelTimeSeconds < 0) {
    throw new Error('TomTom route summary or geometry contains invalid cumulative values.');
  }
  const distances = geometricDistances.map((distance) => distance * lengthMeters / geometricLength);
  distances[0] = 0;
  distances[distances.length - 1] = lengthMeters;

  const timedPoints = new Map<number, number>([
    [0, 0],
    [coordinates.length - 1, travelTimeSeconds],
  ]);
  for (const entry of route.progress) {
    const pointIndex = entry.pointIndex;
    const time = finiteNumber(entry.travelTimeInSeconds);
    if (typeof pointIndex !== 'number' || !Number.isSafeInteger(pointIndex) ||
      pointIndex <= 0 || pointIndex >= coordinates.length - 1 || time === null || time < 0) {
      continue;
    }
    timedPoints.set(pointIndex, time);
  }

  const timeAnchors = [...timedPoints.entries()].sort(([indexA], [indexB]) => indexA - indexB);
  const cumulativeTimes = new Array<number>(coordinates.length);
  for (let anchorIndex = 0; anchorIndex < timeAnchors.length - 1; anchorIndex += 1) {
    const [startIndex, startTime] = timeAnchors[anchorIndex]!;
    const [endIndex, endTime] = timeAnchors[anchorIndex + 1]!;
    const startDistance = distances[startIndex]!;
    const distanceSpan = distances[endIndex]! - startDistance;
    for (let pointIndex = startIndex; pointIndex <= endIndex; pointIndex += 1) {
      const fraction = distanceSpan > 0
        ? (distances[pointIndex]! - startDistance) / distanceSpan
        : (pointIndex - startIndex) / (endIndex - startIndex);
      cumulativeTimes[pointIndex] = startTime + (endTime - startTime) * fraction;
    }
  }
  cumulativeTimes[0] = 0;
  cumulativeTimes[cumulativeTimes.length - 1] = travelTimeSeconds;

  return {
    progress: coordinates.map((point, index) => ({
      point,
      distanceInMeters: distances[index]!,
      travelTimeInSeconds: cumulativeTimes[index]!,
    })),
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
  verbose = false,
  saveSample?: (data: unknown) => void,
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
  const requestBody = JSON.stringify({ supportingPoints: routePoints });
  const requestBodySize = Buffer.byteLength(requestBody);
  const logRequest = () => {
    if (diagnose) {
      console.log(
        `TomTom request: waypoints=2, supportingPoints=${routePoints.length}, ` +
        `URL length=${requestUrl.length}, body=${requestBodySize} bytes`,
      );
    }
    if (requestUrl.length > 4000) console.warn(`Warning: TomTom URL is ${requestUrl.length} characters (over 4000).`);
    if (requestBodySize > 1_000_000) console.warn(`Warning: TomTom body is ${requestBodySize} bytes (over 1 MB).`);
  };
  if (!reserveRequest()) throw new TomTomRequestError('TomTom request budget exhausted.', 0);
  let attempts = 1;
  const requestedAt = new Date().toISOString();
  logRequest();
  try {
    const data = await fetchJson('tomtom', url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: requestBody,
    }, {
      onRetry: () => {
        if (!reserveRequest()) return false;
        attempts += 1;
        logRequest();
        return true;
      },
    });
    if (saveSample) saveSample(redactResponseValue(data, apiKey));
    if (verbose) logRouteResponse(data, apiKey);
    const route = parseTomTomRoute(data);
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
    if (error instanceof FetchJsonError) {
      throw new TomTomRequestError(error.message, attempts);
    }
    throw new TomTomRequestError(
      error instanceof Error ? error.message : 'TomTom returned an invalid route.',
      attempts,
    );
  }
}
