import {
  distanceM,
  shouldKeepPoint,
  trimTripEnds,
  TRIP_LIMITS,
  uploadableCount,
  validateTripPoint,
  type TripPoint,
} from '../src/lib/tripLog';
import { handleEndTrip, handleStartTrip, handleTripPoints, type TripApiConfig } from '../src/lib/server/tripApi';
import type { TripStore } from '../src/lib/server/tripStore';

let failures = 0;
function report(name: string, passed: boolean, detail = ''): void {
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${!passed && detail ? ` (${detail})` : ''}`);
  if (!passed) failures += 1;
}

const NOW = Date.parse('2026-12-10T15:00:00Z');
const iso = (offsetSeconds: number) => new Date(NOW + offsetSeconds * 1000).toISOString();
// About 1 m of latitude in degrees, for building traces near Saddar.
const M_LAT = 1 / 110_540;
const point = (northM: number, offsetSeconds: number, accuracy = 8): TripPoint => ({
  t: iso(offsetSeconds), lat: 24.86 + northM * M_LAT, lon: 67.03, accuracy, speed: 10, heading: 0,
});

function sharedRuleTests(): void {
  report('A valid Karachi point passes validation', validateTripPoint(point(0, -10), NOW).ok);
  const outside = validateTripPoint({ ...point(0, -10), lat: 31.52, lon: 74.35 }, NOW);
  report('A point outside Karachi is rejected', !outside.ok && outside.error.includes('outside'));
  const inaccurate = validateTripPoint(point(0, -10, 41), NOW);
  report('A point with accuracy > 40 m is rejected', !inaccurate.ok && inaccurate.error.includes('accuracy'));
  const future = validateTripPoint(point(0, 600), NOW);
  report('A point timestamped in the future is rejected', !future.ok && future.error.includes('future'));
  report('A point within the 2 minute clock skew is accepted', validateTripPoint(point(0, 60), NOW).ok);
  const stale = validateTripPoint(point(0, -8 * 24 * 3600), NOW);
  report('A point older than 7 days is rejected', !stale.ok);
  report('Non-numeric coordinates are rejected', !validateTripPoint({ ...point(0, -10), lat: '24.86' }, NOW).ok);

  report(
    'Keep rule: drops inaccurate fixes, keeps after 3 s or 15 m',
    !shouldKeepPoint(null, point(0, 0, 45)) &&
      shouldKeepPoint(null, point(0, 0)) &&
      !shouldKeepPoint(point(0, 0), point(5, 1)) &&
      shouldKeepPoint(point(0, 0), point(5, 3)) &&
      shouldKeepPoint(point(0, 0), point(16, 1)),
  );

  // 0..1000 m north in 25 m steps.
  const trace = Array.from({ length: 41 }, (_, index) => point(index * 25, index * 3));
  const trimmed = trimTripEnds(trace);
  report(
    'Privacy trim removes the first and last 150 m',
    trimmed.length > 0 &&
      distanceM(trace[0]!, trimmed[0]!) > TRIP_LIMITS.privacyTrimM &&
      distanceM(trace[trace.length - 1]!, trimmed[trimmed.length - 1]!) > TRIP_LIMITS.privacyTrimM &&
      distanceM(trace[0]!, trimmed[0]!) < TRIP_LIMITS.privacyTrimM + 30 &&
      distanceM(trace[trace.length - 1]!, trimmed[trimmed.length - 1]!) < TRIP_LIMITS.privacyTrimM + 30,
  );
  report('A trip that never leaves 150 m uploads nothing', trimTripEnds(trace.slice(0, 6)).length === 0);
  report(
    'While recording, the last 150 m are held back from upload',
    uploadableCount(trace) === trace.filter((item) => distanceM(item, trace[trace.length - 1]!) > TRIP_LIMITS.privacyTrimM).length &&
      uploadableCount(trace) >= trace.length - 7 && uploadableCount(trace.slice(0, 3)) === 0,
  );
}

function fakeStore(): TripStore & { inserted: TripPoint[]; ended: boolean } {
  const store = {
    inserted: [] as TripPoint[],
    ended: false,
    async createTrip() { return '11111111-2222-4333-8444-555555555555'; },
    async getTrip(tripId: string) {
      return tripId === '11111111-2222-4333-8444-555555555555'
        ? { id: tripId, started_at: iso(-3600), ended_at: store.ended ? iso(-10) : null }
        : null;
    },
    async insertPoints(_tripId: string, points: TripPoint[]) { store.inserted.push(...points); },
    async countPoints() { return store.inserted.length; },
    async endTrip() { store.ended = true; },
  };
  return store;
}

const TOKEN = 'team-token-for-tests';
const TRIP_ID = '11111111-2222-4333-8444-555555555555';
function post(body: unknown, token: string | null = TOKEN): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers['x-team-token'] = token;
  return new Request('http://localhost/api/trips/x', { method: 'POST', headers, body: JSON.stringify(body) });
}

async function apiTests(): Promise<void> {
  const store = fakeStore();
  const config: TripApiConfig = { teamToken: TOKEN, store, now: () => NOW };
  const startBody = { recorderName: 'Test Driver', vehicle: 'car', deviceId: 'device-1234-abcd' };

  const noToken = await handleStartTrip(post(startBody, null), config);
  const badToken = await handleStartTrip(post(startBody, 'wrong'), config);
  report('API: missing or wrong team token returns 401', noToken.status === 401 && badToken.status === 401);
  const unconfigured = await handleStartTrip(post(startBody), { teamToken: undefined, store });
  report('API: unconfigured server refuses uploads (503)', unconfigured.status === 503);

  const started = await handleStartTrip(post(startBody), config);
  const startedJson = await started.json() as { tripId?: string };
  report('API: start returns a tripId', started.status === 200 && startedJson.tripId === TRIP_ID);
  const badVehicle = await handleStartTrip(post({ ...startBody, vehicle: 'rickshaw' }), config);
  const badName = await handleStartTrip(post({ ...startBody, recorderName: 'x'.repeat(61) }), config);
  report('API: start validates vehicle and name', badVehicle.status === 400 && badName.status === 400);

  const goodPoints = Array.from({ length: 5 }, (_, index) => point(index * 20, index * 3 - 300));
  const accepted = await handleTripPoints(post({ tripId: TRIP_ID, points: goodPoints }), config);
  report('API: valid points are stored', accepted.status === 200 && store.inserted.length === 5);

  const outside = await handleTripPoints(post({ tripId: TRIP_ID, points: [{ ...goodPoints[0], lat: 24.0 }] }), config);
  const outsideJson = await outside.json() as { error?: string };
  report('API: a point outside Karachi returns 400', outside.status === 400 && (outsideJson.error ?? '').includes('outside'));
  const tooMany = Array.from({ length: 501 }, (_, index) => point(index, -600 + index));
  const tooManyResponse = await handleTripPoints(post({ tripId: TRIP_ID, points: tooMany }), config);
  report('API: more than 500 points returns 400', tooManyResponse.status === 400);
  const future = await handleTripPoints(post({ tripId: TRIP_ID, points: [point(0, 3600)] }), config);
  report('API: future timestamps return 400', future.status === 400);
  const badTrip = await handleTripPoints(post({ tripId: 'not-a-uuid', points: goodPoints }), config);
  const unknownTrip = await handleTripPoints(post({ tripId: '99999999-2222-4333-8444-555555555555', points: goodPoints }), config);
  report('API: invalid or unknown tripId is rejected', badTrip.status === 400 && unknownTrip.status === 404);
  const oversized = await handleTripPoints(new Request('http://localhost/api/trips/points', {
    method: 'POST',
    headers: { 'x-team-token': TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ tripId: TRIP_ID, points: goodPoints, padding: 'x'.repeat(TRIP_LIMITS.maxBodyBytes) }),
  }), config);
  const notJson = await handleTripPoints(new Request('http://localhost/api/trips/points', {
    method: 'POST', headers: { 'x-team-token': TOKEN }, body: 'not json',
  }), config);
  report('API: oversized and non-JSON bodies are rejected', oversized.status === 413 && notJson.status === 400);
  report('API: rejected requests store nothing', store.inserted.length === 5);

  const ended = await handleEndTrip(post({ tripId: TRIP_ID }), config);
  const endedJson = await ended.json() as { pointCount?: number };
  report('API: end records the point count', ended.status === 200 && endedJson.pointCount === 5 && store.ended);
  const afterEnd = await handleTripPoints(post({ tripId: TRIP_ID, points: goodPoints }), config);
  report('API: points for an ended trip return 409', afterEnd.status === 409);
}

async function main(): Promise<void> {
  sharedRuleTests();
  await apiTests();
  console.log(failures === 0 ? 'All trip checks passed.' : `${failures} trip check(s) failed.`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : 'Trip test failed.');
  process.exitCode = 1;
});
