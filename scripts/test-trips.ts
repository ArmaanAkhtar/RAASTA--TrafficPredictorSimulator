import * as fs from 'node:fs';
import * as path from 'node:path';
import { segmentGeometry, toLatLon } from '../collector/geometry';
import { buildSegmentIndex, matchTrip, type MatchableSegment } from '../collector/tripMatching';
import { parseRoadGraphBinary } from '../src/lib/roadGraph';
import type { Pt, Segment } from '../src/lib/types';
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

// ---- Map matching ------------------------------------------------------------------------

function polylineLength(points: Pt[]): number {
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += Math.hypot(points[index]![0] - points[index - 1]![0], points[index]![1] - points[index - 1]![1]);
  }
  return total;
}

/** Position and bearing at distance `at` along a polyline. */
function along(points: Pt[], at: number): { p: Pt; bearing: number } {
  let remaining = Math.max(0, at);
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!;
    const b = points[index]!;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (remaining <= length || index === points.length - 1) {
      const t = length > 0 ? Math.min(1, remaining / length) : 0;
      return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], bearing: (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180 / Math.PI + 360) % 360 };
    }
    remaining -= length;
  }
  return { p: points[0]!, bearing: 0 };
}

function extend(points: Pt[], leadM: number, tailM: number): Pt[] {
  const [a, b] = [points[0]!, points[1]!];
  const [y, z] = [points[points.length - 2]!, points[points.length - 1]!];
  const unit = (from: Pt, to: Pt): Pt => {
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    return [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
  };
  const start = unit(a, b);
  const end = unit(y, z);
  return [[a[0] - start[0] * leadM, a[1] - start[1] * leadM], ...points, [z[0] + end[0] * tailM, z[1] + end[1] * tailM]];
}

let seed = 42;
function noise(amplitude: number): number {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return (seed / 2_147_483_648 * 2 - 1) * amplitude;
}

interface TraceOptions {
  speed: number;
  everyS: number;
  noiseM: number;
  startAtM?: number;
  stop?: { atM: number; seconds: number };
  wrongDirectionAtM?: number;
}

/** Drive a polyline: fixes every `everyS` seconds, lateral noise, an optional stop and one reversed-heading fix. */
function syntheticTrace(route: Pt[], options: TraceOptions): TripPoint[] {
  const total = polylineLength(route);
  const fixes: Array<{ tS: number; p: Pt; speed: number | null; heading: number | null }> = [];
  let tS = 0;
  let at = options.startAtM ?? 0;
  let stopped = false;
  while (at <= total) {
    const { p, bearing } = along(route, at);
    const side = noise(options.noiseM);
    const rad = bearing * Math.PI / 180;
    fixes.push({ tS, p: [p[0] + Math.cos(rad) * side, p[1] - Math.sin(rad) * side], speed: options.speed, heading: bearing });
    if (options.wrongDirectionAtM !== undefined && at < options.wrongDirectionAtM && at + options.speed * options.everyS >= options.wrongDirectionAtM) {
      fixes.push({ tS: tS + options.everyS / 2, p: along(route, at + options.speed * options.everyS / 2).p, speed: options.speed, heading: (bearing + 180) % 360 });
    }
    const next = at + options.speed * options.everyS;
    if (options.stop && !stopped && next > options.stop.atM) {
      // Drive to the stop point, wait with GPS jitter, then continue.
      const toStop = (options.stop.atM - at) / options.speed;
      const stopPoint = along(route, options.stop.atM).p;
      for (let waited = 0; waited <= options.stop.seconds; waited += options.everyS) {
        fixes.push({ tS: tS + toStop + waited, p: [stopPoint[0] + noise(3), stopPoint[1] + noise(3)], speed: 0, heading: null });
      }
      tS += toStop + options.stop.seconds + (next - options.stop.atM) / options.speed;
      stopped = true;
    } else {
      tS += options.everyS;
    }
    at = next;
  }
  return fixes.map((fix) => {
    const { latitude, longitude } = toLatLon(fix.p);
    return { t: iso(fix.tS - 3600), lat: latitude, lon: longitude, accuracy: 6, speed: fix.speed, heading: fix.heading };
  });
}

function straightSegment(id: string, startX: number, lengthM: number): MatchableSegment {
  const from: Pt = [startX, 0];
  const to: Pt = [startX + lengthM, 0];
  const ll = (p: Pt) => { const { latitude, longitude } = toLatLon(p); return [latitude, longitude] as [number, number]; };
  return {
    segment: {
      id, roadId: 'test-road', roadName: 'Test Road', dir: 'A', type: 'arterial', lengthM,
      from, to, fromLatLon: ll(from), toLatLon: ll(to), heading: 90, edgeIds: [],
    },
    geometry: Array.from({ length: Math.round(lengthM / 50) + 1 }, (_, index) => [startX + index * lengthM / Math.round(lengthM / 50), 0] as Pt),
  };
}

function matchingTests(): void {
  // Exact interpolation on a straight synthetic road: 10 m/s, fixes every 3 s starting 45 m before the start.
  const straight = buildSegmentIndex([straightSegment('straight-1000', 0, 1000), straightSegment('straight-short', 1000, 300)]);
  const exact = matchTrip(syntheticTrace([[-45, 0], [1400, 0]], { speed: 10, everyS: 3, noiseM: 0 }), straight);
  const exactTraversal = exact.traversals.find((item) => item.segment.id === 'straight-1000');
  report(
    'Interpolated entry/exit times give the exact travel time (1000 m at 10 m/s = 100 s)',
    exactTraversal !== undefined && Math.abs(exactTraversal.travelS - 100) < 0.01 &&
      Math.abs(exactTraversal.entryMs - (NOW - 3600_000 + 4500)) < 1 && exactTraversal.lengthOk,
    exactTraversal ? `travel ${exactTraversal.travelS}` : 'no traversal',
  );
  report(
    'Segments shorter than 400 m get no row',
    !exact.traversals.some((item) => item.segment.id === 'straight-short') &&
      exact.skipped.some((item) => item.segmentId === 'straight-short' && item.reason.includes('short')),
  );
  const midStart = matchTrip(syntheticTrace([[-45, 0], [1400, 0]], { speed: 10, everyS: 3, noiseM: 0, startAtM: 300 }), straight);
  report(
    'A trace that starts mid-segment does not produce a row for that segment',
    !midStart.traversals.some((item) => item.segment.id === 'straight-1000') &&
      midStart.skipped.some((item) => item.segmentId === 'straight-1000'),
  );
  const inaccurate = matchTrip(syntheticTrace([[-45, 0], [1400, 0]], { speed: 10, everyS: 3, noiseM: 0 }).map((item, index) =>
    index % 2 === 0 ? { ...item, accuracy: 55 } : item), straight);
  report('Points with accuracy > 40 m are ignored by the matcher', inaccurate.ignoredInaccurate > 0 && inaccurate.usedPoints < exact.usedPoints);

  // Real data: two consecutive directed segments from public/data/segments.json with road-graph geometry.
  const root = process.cwd();
  const segments = JSON.parse(fs.readFileSync(path.join(root, 'public', 'data', 'segments.json'), 'utf8')) as Segment[];
  const buffer = fs.readFileSync(path.join(root, 'public', 'data', 'road_graph.bin'));
  const graph = parseRoadGraphBinary(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
  if (!graph) throw new Error('road_graph.bin could not be parsed.');
  const matchable: MatchableSegment[] = [];
  for (const segment of segments) {
    try { matchable.push({ segment, geometry: segmentGeometry(segment, graph) }); } catch { /* segments without geometry are not matchable */ }
  }
  const byId = new Map(matchable.map((item) => [item.segment.id, item]));
  const pair = matchable
    .filter((item) => item.segment.roadName === 'Shahrah-e-Faisal' && item.segment.lengthM >= 600)
    .sort((a, b) => a.segment.id.localeCompare(b.segment.id))
    .flatMap((first) => {
      const end = first.geometry[first.geometry.length - 1]!;
      const second = matchable.find((item) => item !== first && item.segment.roadId === first.segment.roadId &&
        item.segment.dir === first.segment.dir && item.segment.lengthM >= 600 &&
        Math.hypot(item.geometry[0]![0] - end[0], item.geometry[0]![1] - end[1]) < 1);
      return second ? [[first, second] as const] : [];
    })[0];
  if (!pair) {
    report('Found two consecutive Shahrah-e-Faisal segments for the real-geometry test', false);
    return;
  }
  const [first, second] = pair;
  const index = buildSegmentIndex(matchable);
  const firstLength = polylineLength(first.geometry);
  const secondLength = polylineLength(second.geometry);
  const lead = 120;
  const route = extend([...first.geometry, ...second.geometry.slice(1)], lead, 120);
  const trace = syntheticTrace(route, {
    speed: 10,
    everyS: 3,
    noiseM: 4,
    stop: { atM: lead + firstLength + secondLength / 2, seconds: 60 },
    wrongDirectionAtM: lead + firstLength / 2,
  });
  const result = matchTrip(trace, index);
  const t1 = result.traversals.find((item) => item.segment.id === first.segment.id);
  const t2 = result.traversals.find((item) => item.segment.id === second.segment.id);
  const wrongIndex = trace.findIndex((item) => item.heading !== null && trace[0]!.heading !== null &&
    Math.abs(((item.heading - (along(route, lead + firstLength / 2).bearing) + 540) % 360) - 180) > 150);
  const onFirst = result.assignment.filter((id) => id === first.segment.id).length;
  report(
    `Map matching follows ${first.segment.roadName} ${first.segment.dir} (${first.segment.id} -> ${second.segment.id}) despite 4 m noise`,
    onFirst >= Math.floor(firstLength / 30) - 2 && result.assignment.filter((id) => id === second.segment.id).length >= Math.floor(secondLength / 30),
    `points on first=${onFirst}`,
  );
  report(
    'The wrong-direction fix is not matched to the segment and does not break the traversal',
    wrongIndex > 0 && result.assignment[wrongIndex] !== first.segment.id && t1 !== undefined,
    `assigned ${String(result.assignment[wrongIndex])}`,
  );
  report(
    'Travel time of the first segment is interpolated at its boundaries',
    t1 !== undefined && Math.abs(t1.travelS - firstLength / 10) < 1.5 && t1.lengthOk,
    t1 ? `expected ${(firstLength / 10).toFixed(1)} s, got ${t1.travelS.toFixed(1)} s` : 'missing',
  );
  report(
    'A 60 s stop is included in the second segment travel time and does not inflate its length',
    t2 !== undefined && Math.abs(t2.travelS - (secondLength / 10 + 60)) < 1.5 && t2.lengthOk,
    t2 ? `expected ${(secondLength / 10 + 60).toFixed(1)} s, got ${t2.travelS.toFixed(1)} s, length ${t2.matchedLengthM.toFixed(0)} m` : 'missing',
  );
  const opposite = [...byId.values()].filter((item) => item.segment.roadId === first.segment.roadId && item.segment.dir !== first.segment.dir);
  report(
    'No row is written for the opposite carriageway',
    opposite.length > 0 && !result.traversals.some((item) => item.segment.dir !== first.segment.dir && item.segment.roadId === first.segment.roadId),
  );
}

async function main(): Promise<void> {
  sharedRuleTests();
  await apiTests();
  matchingTests();
  console.log(failures === 0 ? 'All trip checks passed.' : `${failures} trip check(s) failed.`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : 'Trip test failed.');
  process.exitCode = 1;
});
