// Request handlers behind POST /api/trips/{start,points,end}. Kept free of Next.js imports so
// scripts/test-trips.ts can call them directly with a fake store.
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  isDeviceId,
  isUuid,
  isVehicle,
  TRIP_LIMITS,
  validateTimestamp,
  validateTripPoint,
  type TripPoint,
} from '../tripLog';
import { supabaseTripStore, type TripStore } from './tripStore';

export interface TripApiConfig {
  /** Shared team token; requests are refused when unset. */
  teamToken: string | undefined;
  /** null when Supabase is not configured. */
  store: TripStore | null;
  now?: () => number;
}

export function tripApiConfigFromEnv(): TripApiConfig {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_KEY?.trim();
  return {
    teamToken: process.env.TEAM_UPLOAD_TOKEN?.trim() || undefined,
    store: url && key ? supabaseTripStore(url, key) : null,
  };
}

const NO_STORE = { 'cache-control': 'no-store' };

function json(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function tokenMatches(supplied: string | null, expected: string): boolean {
  return supplied !== null && timingSafeEqual(digest(supplied), digest(expected));
}

type Parsed = { ok: true; body: Record<string, unknown>; store: TripStore; now: number } | { ok: false; response: Response };

/** Shared checks: configuration, team token, body size and JSON shape. */
async function parseRequest(request: Request, config: TripApiConfig): Promise<Parsed> {
  if (!config.teamToken || !config.store) {
    console.error('Trip API is not configured: set TEAM_UPLOAD_TOKEN, SUPABASE_URL and SUPABASE_SERVICE_KEY.');
    return { ok: false, response: json(503, { error: 'Trip upload is not configured on this server.' }) };
  }
  if (!tokenMatches(request.headers.get('x-team-token'), config.teamToken)) {
    return { ok: false, response: json(401, { error: 'Missing or wrong team token.' }) };
  }
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (declaredLength > TRIP_LIMITS.maxBodyBytes) {
    return { ok: false, response: json(413, { error: 'Request body is too large.' }) };
  }
  const text = await request.text();
  if (text.length > TRIP_LIMITS.maxBodyBytes) {
    return { ok: false, response: json(413, { error: 'Request body is too large.' }) };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, response: json(400, { error: 'Body must be JSON.' }) };
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, response: json(400, { error: 'Body must be a JSON object.' }) };
  }
  return { ok: true, body: body as Record<string, unknown>, store: config.store, now: (config.now ?? Date.now)() };
}

function storeFailure(error: unknown): Response {
  // Details (never the key) go to the server log; the browser gets a generic message.
  console.error(`Trip API storage error: ${error instanceof Error ? error.message : 'unknown error'}`);
  return json(502, { error: 'Could not save to the database. Try again later.' });
}

export async function handleStartTrip(request: Request, config: TripApiConfig): Promise<Response> {
  const parsed = await parseRequest(request, config);
  if (!parsed.ok) return parsed.response;
  const { body, store, now } = parsed;
  const recorderName = typeof body.recorderName === 'string' ? body.recorderName.trim() : '';
  if (!recorderName || recorderName.length > TRIP_LIMITS.maxNameLength) {
    return json(400, { error: `recorderName must be 1-${TRIP_LIMITS.maxNameLength} characters.` });
  }
  if (!isVehicle(body.vehicle)) return json(400, { error: "vehicle must be 'car' or 'bike'." });
  if (!isDeviceId(body.deviceId)) return json(400, { error: 'deviceId must be 8-64 letters, digits or dashes.' });
  let startedAt = new Date(now).toISOString();
  if (body.startedAt !== undefined) {
    const time = validateTimestamp(body.startedAt, now, 'startedAt');
    if (!time.ok) return json(400, { error: time.error });
    startedAt = new Date(time.ms).toISOString();
  }
  try {
    const tripId = await store.createTrip({ device_id: body.deviceId, recorder_name: recorderName, vehicle: body.vehicle, started_at: startedAt });
    return json(200, { tripId });
  } catch (error) {
    return storeFailure(error);
  }
}

export async function handleTripPoints(request: Request, config: TripApiConfig): Promise<Response> {
  const parsed = await parseRequest(request, config);
  if (!parsed.ok) return parsed.response;
  const { body, store, now } = parsed;
  if (!isUuid(body.tripId)) return json(400, { error: 'tripId must be a UUID.' });
  if (!Array.isArray(body.points) || body.points.length === 0) return json(400, { error: 'points must be a non-empty array.' });
  if (body.points.length > TRIP_LIMITS.maxPointsPerUpload) {
    return json(400, { error: `At most ${TRIP_LIMITS.maxPointsPerUpload} points per request.` });
  }
  const points: TripPoint[] = [];
  for (const [index, raw] of body.points.entries()) {
    const result = validateTripPoint(raw, now);
    if (!result.ok) return json(400, { error: `points[${index}]: ${result.error}` });
    points.push(result.point);
  }
  try {
    const trip = await store.getTrip(body.tripId);
    if (!trip) return json(404, { error: 'Trip not found.' });
    if (trip.ended_at) return json(409, { error: 'Trip has already ended.' });
    await store.insertPoints(body.tripId, points);
    return json(200, { accepted: points.length });
  } catch (error) {
    return storeFailure(error);
  }
}

export async function handleEndTrip(request: Request, config: TripApiConfig): Promise<Response> {
  const parsed = await parseRequest(request, config);
  if (!parsed.ok) return parsed.response;
  const { body, store, now } = parsed;
  if (!isUuid(body.tripId)) return json(400, { error: 'tripId must be a UUID.' });
  let endedAt = new Date(now).toISOString();
  if (body.endedAt !== undefined) {
    const time = validateTimestamp(body.endedAt, now, 'endedAt');
    if (!time.ok) return json(400, { error: time.error });
    endedAt = new Date(time.ms).toISOString();
  }
  try {
    const trip = await store.getTrip(body.tripId);
    if (!trip) return json(404, { error: 'Trip not found.' });
    if (trip.ended_at) return json(200, { ended: true, pointCount: null, alreadyEnded: true });
    if (trip.started_at && Date.parse(endedAt) < Date.parse(trip.started_at)) {
      return json(400, { error: 'endedAt is before the trip started.' });
    }
    const pointCount = await store.countPoints(body.tripId);
    await store.endTrip(body.tripId, endedAt, pointCount);
    return json(200, { ended: true, pointCount });
  } catch (error) {
    return storeFailure(error);
  }
}
