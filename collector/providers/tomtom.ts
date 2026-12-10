import { fetchJson, FetchJsonError } from '../http';
import {
  MAX_ROUTE_LOCATIONS,
  RouteRequestError,
  routeLocations,
  type LatLon,
  type LegSummary,
  type RequestMode,
  type RouteLeg,
  type RouteResult,
} from '../legs';

const TOMTOM_ROUTE_URL = 'https://api.tomtom.com/routing/1/calculateRoute';

interface TomTomSummary {
  travelTimeInSeconds?: unknown;
  noTrafficTravelTimeInSeconds?: unknown;
  trafficDelayInSeconds?: unknown;
  lengthInMeters?: unknown;
}

interface TomTomRoute {
  summary?: TomTomSummary;
  legs?: Array<{ summary?: TomTomSummary }>;
}

interface TomTomResponse {
  routes?: TomTomRoute[];
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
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
  const legs = Array.isArray(route.legs) ? route.legs : [];
  const safeLegSummaries = redactResponseValue(legs.slice(0, 3).map((leg) => leg.summary ?? null), apiKey);
  console.log(
    `TomTom response structure: routeKeys=${JSON.stringify(Object.keys(route))}, ` +
    `legs=${legs.length}, firstLegSummaries=${JSON.stringify(safeLegSummaries)}`,
  );
}

/** Read routes[0].legs[i].summary for every leg; leg i belongs to requested leg i. */
export function parseTomTomLegSummaries(data: unknown): LegSummary[] {
  const route = routeFromResponse(data);
  if (!Array.isArray(route.legs) || route.legs.length === 0) {
    throw new Error('TomTom response has no routes[0].legs array.');
  }
  return route.legs.map((leg, index) => {
    const summary = leg.summary;
    const travelTimeSeconds = finiteNumber(summary?.travelTimeInSeconds);
    const lengthMeters = finiteNumber(summary?.lengthInMeters);
    if (travelTimeSeconds === null || lengthMeters === null || travelTimeSeconds < 0 || lengthMeters < 0) {
      throw new Error(`TomTom leg ${index + 1} summary is missing a valid travelTimeInSeconds or lengthInMeters.`);
    }
    return {
      travelTimeSeconds,
      noTrafficTravelTimeSeconds: finiteNumber(summary?.noTrafficTravelTimeInSeconds),
      trafficDelaySeconds: finiteNumber(summary?.trafficDelayInSeconds),
      lengthMeters,
    };
  });
}

function formatLocation(point: LatLon): string {
  return `${point.latitude},${point.longitude}`;
}

/**
 * per-leg: every segment boundary is a URL location and the body has one `legs` entry per leg.
 * per-segment: a single leg with top-level supportingPoints (the body form TomTom already accepts).
 */
export function buildTomTomRequest(
  legs: RouteLeg[],
  apiKey: string,
  mode: RequestMode,
): { url: URL; body: string; locationCount: number; supportingPointCount: number } {
  if (!legs.length) throw new Error('Cannot route an empty leg list.');
  if (mode === 'per-segment' && legs.length !== 1) throw new Error('A per-segment request must contain exactly one leg.');
  const locations = routeLocations(legs);
  if (locations.length > MAX_ROUTE_LOCATIONS) {
    throw new Error(`TomTom request has ${locations.length} locations (limit ${MAX_ROUTE_LOCATIONS}).`);
  }
  for (const [index, leg] of legs.entries()) {
    if (leg.supportingPoints.length < 2) throw new Error(`Leg ${index + 1} has fewer than two supporting points.`);
  }

  const url = new URL(`${TOMTOM_ROUTE_URL}/${locations.map(formatLocation).join(':')}/json`);
  url.searchParams.set('traffic', 'true');
  url.searchParams.set('computeTravelTimeFor', 'all');
  url.searchParams.set('routeType', 'fastest');
  url.searchParams.set('travelMode', 'car');
  url.searchParams.set('minDeviationDistance', '0');
  url.searchParams.set('key', apiKey);

  const body = mode === 'per-leg'
    ? { legs: legs.map((leg) => ({ supportingPoints: leg.supportingPoints })) }
    : { supportingPoints: legs[0]!.supportingPoints };
  return {
    url,
    body: JSON.stringify(body),
    locationCount: locations.length,
    supportingPointCount: legs.reduce((count, leg) => count + leg.supportingPoints.length, 0),
  };
}

export interface TomTomFetchOptions {
  diagnose?: boolean;
  verbose?: boolean;
  saveSample?: (data: unknown) => void;
}

export async function fetchTomTomRoute(
  legs: RouteLeg[],
  mode: RequestMode,
  apiKey: string,
  reserveRequest: () => boolean,
  options: TomTomFetchOptions = {},
): Promise<RouteResult> {
  const request = buildTomTomRequest(legs, apiKey, mode);
  const requestUrl = request.url.toString();
  const requestBodySize = Buffer.byteLength(request.body);
  const logRequest = () => {
    if (options.diagnose) {
      console.log(
        `TomTom ${mode} request: locations=${request.locationCount}, legs=${legs.length}, ` +
        `supportingPoints=${request.supportingPointCount}, URL length=${requestUrl.length}, body=${requestBodySize} bytes`,
      );
    }
    if (requestUrl.length > 4000) console.warn(`Warning: TomTom URL is ${requestUrl.length} characters (over 4000).`);
    if (requestBodySize > 1_000_000) console.warn(`Warning: TomTom body is ${requestBodySize} bytes (over 1 MB).`);
  };
  if (!reserveRequest()) throw new RouteRequestError('TomTom request budget exhausted.', null, true);
  let attempts = 1;
  const requestedAt = new Date().toISOString();
  logRequest();
  let data: unknown;
  try {
    data = await fetchJson('tomtom', request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: request.body,
    }, {
      onRetry: () => {
        if (!reserveRequest()) return false;
        attempts += 1;
        logRequest();
        return true;
      },
    });
  } catch (error) {
    if (error instanceof FetchJsonError) throw new RouteRequestError(error.message, error.status);
    throw new RouteRequestError(error instanceof Error ? error.message : 'TomTom request failed.', null);
  }
  try {
    if (options.saveSample) options.saveSample(redactResponseValue(data, apiKey));
    if (options.verbose) logRouteResponse(data, apiKey);
    const summaries = parseTomTomLegSummaries(data);
    if (summaries.length !== legs.length) {
      throw new Error(
        `TomTom returned ${summaries.length} leg(s) for ${legs.length} requested leg(s) ` +
        `(${request.locationCount} locations); legs cannot be matched to segments.`,
      );
    }
    return { legs: summaries, attempts, observedAt: requestedAt };
  } catch (error) {
    throw new RouteRequestError(error instanceof Error ? error.message : 'TomTom returned an invalid route.', null);
  }
}
