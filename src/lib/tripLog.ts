// Shared GPS trip-logging rules, used by the /record page, the /api/trips handlers and
// scripts/process-trips.ts. No browser- or Node-only APIs here.
import { MAP_BBOX } from './mapBounds';

export type Vehicle = 'car' | 'bike';

export interface TripPoint {
  /** ISO 8601 time of the GPS fix. */
  t: string;
  lat: number;
  lon: number;
  /** Horizontal accuracy in metres. */
  accuracy: number;
  /** m/s, null when the device does not report it. */
  speed: number | null;
  /** Degrees clockwise from north, null when unknown. */
  heading: number | null;
}

export const TRIP_LIMITS = {
  maxPointsPerUpload: 500,
  maxAccuracyM: 40,
  /** Keep a fix when this many seconds have passed since the last kept fix... */
  keepEverySeconds: 3,
  /** ...or when it is this far from the last kept fix. */
  keepEveryMetres: 15,
  /** Points within this distance of the trip's start and end are never uploaded. */
  privacyTrimM: 150,
  /** Allowed device clock drift into the future. */
  maxClockSkewMs: 2 * 60 * 1000,
  /** Oldest point the API accepts (lets an interrupted trip be finished a few days later). */
  maxPointAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxNameLength: 60,
  maxSpeedMps: 70,
  maxBodyBytes: 256 * 1024,
} as const;

export const KARACHI_BBOX = MAP_BBOX;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID_PATTERN.test(value);
}

export function isVehicle(value: unknown): value is Vehicle {
  return value === 'car' || value === 'bike';
}

export function isInKarachi(lat: number, lon: number): boolean {
  return lat >= KARACHI_BBOX.south && lat <= KARACHI_BBOX.north &&
    lon >= KARACHI_BBOX.west && lon <= KARACHI_BBOX.east;
}

export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = (degrees: number) => degrees * Math.PI / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Parse an ISO time and check it is not in the future (with clock skew) nor too old. */
export function validateTimestamp(value: unknown, now: number, label = 't'): { ok: true; ms: number } | { ok: false; error: string } {
  if (typeof value !== 'string' || value.length > 40) return { ok: false, error: `${label} must be an ISO time string.` };
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return { ok: false, error: `${label} is not a valid time.` };
  if (ms > now + TRIP_LIMITS.maxClockSkewMs) return { ok: false, error: `${label} is in the future.` };
  if (ms < now - TRIP_LIMITS.maxPointAgeMs) return { ok: false, error: `${label} is more than 7 days old.` };
  return { ok: true, ms };
}

/** Validate one uploaded GPS point. */
export function validateTripPoint(value: unknown, now: number): { ok: true; point: TripPoint } | { ok: false; error: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, error: 'point must be an object.' };
  const raw = value as Record<string, unknown>;
  const time = validateTimestamp(raw.t, now);
  if (!time.ok) return time;
  if (!finite(raw.lat) || !finite(raw.lon)) return { ok: false, error: 'lat and lon must be numbers.' };
  if (!isInKarachi(raw.lat, raw.lon)) return { ok: false, error: 'point is outside the Karachi area.' };
  if (!finite(raw.accuracy) || raw.accuracy < 0 || raw.accuracy > TRIP_LIMITS.maxAccuracyM) {
    return { ok: false, error: `accuracy must be between 0 and ${TRIP_LIMITS.maxAccuracyM} m.` };
  }
  const speed = raw.speed ?? null;
  if (speed !== null && (!finite(speed) || speed < 0 || speed > TRIP_LIMITS.maxSpeedMps)) {
    return { ok: false, error: `speed must be null or between 0 and ${TRIP_LIMITS.maxSpeedMps} m/s.` };
  }
  const heading = raw.heading ?? null;
  if (heading !== null && (!finite(heading) || heading < 0 || heading > 360)) {
    return { ok: false, error: 'heading must be null or between 0 and 360.' };
  }
  return {
    ok: true,
    point: { t: new Date(time.ms).toISOString(), lat: raw.lat, lon: raw.lon, accuracy: raw.accuracy, speed, heading },
  };
}

/** The 3 s / 15 m rule: drop inaccurate fixes and fixes too close in time and space to the last kept one. */
export function shouldKeepPoint(previous: TripPoint | null, next: TripPoint): boolean {
  if (!(next.accuracy <= TRIP_LIMITS.maxAccuracyM)) return false;
  if (!previous) return true;
  const seconds = (Date.parse(next.t) - Date.parse(previous.t)) / 1000;
  if (seconds < 0) return false;
  return seconds >= TRIP_LIMITS.keepEverySeconds || distanceM(previous, next) >= TRIP_LIMITS.keepEveryMetres;
}

/** Number of leading points before the trip first leaves the radius around its first point. */
export function leadingWithinRadius(points: TripPoint[], radiusM = TRIP_LIMITS.privacyTrimM): number {
  const first = points[0];
  if (!first) return 0;
  const index = points.findIndex((point) => distanceM(first, point) > radiusM);
  return index === -1 ? points.length : index;
}

/** Length of the trailing run of points that all lie within the radius around the last point. */
export function trailingWithinRadius(points: TripPoint[], radiusM = TRIP_LIMITS.privacyTrimM): number {
  const last = points[points.length - 1];
  if (!last) return 0;
  let count = 0;
  for (let index = points.length - 1; index >= 0; index -= 1) {
    if (distanceM(last, points[index]!) > radiusM) break;
    count += 1;
  }
  return count;
}

/**
 * Privacy trim: drop points until the trip first leaves 150 m around its start, and drop the
 * final points that lie within 150 m of its end.
 */
export function trimTripEnds(points: TripPoint[], radiusM = TRIP_LIMITS.privacyTrimM): TripPoint[] {
  const withoutStart = points.slice(leadingWithinRadius(points, radiusM));
  return withoutStart.slice(0, withoutStart.length - trailingWithinRadius(withoutStart, radiusM));
}

/**
 * While recording, points within 150 m of the newest point may turn out to be the end of the
 * trip, so they are held back. Returns how many leading points are safe to upload now.
 */
export function uploadableCount(pending: TripPoint[], radiusM = TRIP_LIMITS.privacyTrimM): number {
  return pending.length - trailingWithinRadius(pending, radiusM);
}
