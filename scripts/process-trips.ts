// npm run trips:process [-- --dry-run] [-- --trip <uuid>]
// Map-matches finished, unprocessed GPS trips to directed segments and writes one observations
// row (source='gps') per fully traversed segment of at least 400 m.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fetchJson } from '../collector/http';
import { segmentGeometry } from '../collector/geometry';
import { buildSegmentIndex, matchTrip, type MatchableSegment, type TripMatchResult } from '../collector/tripMatching';
import { parseRoadGraphBinary } from '../src/lib/roadGraph';
import { isUuid, type TripPoint, type Vehicle } from '../src/lib/tripLog';
import type { Segment } from '../src/lib/types';

const ROOT = process.cwd();
const PAGE_SIZE = 1000;
const INSERT_BATCH = 500;

interface TripRow {
  id: string;
  vehicle: Vehicle | null;
  started_at: string | null;
  ended_at: string | null;
  point_count: number | null;
  processed_at: string | null;
}

interface GpsObservationRow {
  segment_id: string;
  observed_at: string;
  run_id: null;
  travel_s: number;
  no_traffic_s: null;
  traffic_delay_s: null;
  leg_length_m: number;
  length_ok: boolean;
  source: 'gps';
  trip_id: string;
  vehicle: Vehicle | null;
}

function parseArgs(args: string[]): { dryRun: boolean; tripId: string | null } {
  let dryRun = false;
  let tripId: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--trip') {
      const value = args[index + 1];
      if (!isUuid(value)) throw new Error('--trip requires a trip UUID.');
      tripId = value;
      index += 1;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { dryRun, tripId };
}

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name} (run with --env-file=.env.local).`);
  return value;
}

function supabase(baseUrl: string, serviceKey: string) {
  return (resource: string, init: RequestInit = {}) => {
    const headers = new Headers({ apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' });
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
    return fetchJson('supabase', new URL(`/rest/v1/${resource}`, baseUrl), { ...init, headers });
  };
}

function loadMatchableSegments(): MatchableSegment[] {
  const segments = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'segments.json'), 'utf8')) as Segment[];
  const buffer = fs.readFileSync(path.join(ROOT, 'public', 'data', 'road_graph.bin'));
  const graph = parseRoadGraphBinary(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
  if (!graph) throw new Error('public/data/road_graph.bin has an unsupported or invalid format.');
  const matchable: MatchableSegment[] = [];
  for (const segment of segments) {
    try {
      matchable.push({ segment, geometry: segmentGeometry(segment, graph) });
    } catch (error) {
      console.warn(`Skipping segment ${segment.id}: ${error instanceof Error ? error.message : 'no geometry'}`);
    }
  }
  return matchable;
}

async function loadPoints(request: ReturnType<typeof supabase>, tripId: string): Promise<TripPoint[]> {
  const points: TripPoint[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await request(
      `trip_points?select=t,lat,lon,accuracy_m,speed_mps,heading&trip_id=eq.${tripId}&order=t.asc&limit=${PAGE_SIZE}&offset=${offset}`,
    );
    if (!Array.isArray(page)) throw new Error(`Supabase returned an invalid trip_points page for trip ${tripId}.`);
    for (const row of page as Array<Record<string, unknown>>) {
      if (typeof row.t !== 'string' || typeof row.lat !== 'number' || typeof row.lon !== 'number') continue;
      points.push({
        t: row.t,
        lat: row.lat,
        lon: row.lon,
        accuracy: typeof row.accuracy_m === 'number' ? row.accuracy_m : Infinity,
        speed: typeof row.speed_mps === 'number' ? row.speed_mps : null,
        heading: typeof row.heading === 'number' ? row.heading : null,
      });
    }
    if (page.length < PAGE_SIZE) return points;
  }
}

function observationRows(trip: TripRow, result: TripMatchResult): GpsObservationRow[] {
  return result.traversals.map((traversal) => ({
    segment_id: traversal.segment.id,
    observed_at: new Date(traversal.entryMs).toISOString(),
    run_id: null,
    travel_s: Number(traversal.travelS.toFixed(1)),
    no_traffic_s: null,
    traffic_delay_s: null,
    leg_length_m: Number(traversal.matchedLengthM.toFixed(1)),
    length_ok: traversal.lengthOk,
    source: 'gps',
    trip_id: trip.id,
    vehicle: trip.vehicle,
  }));
}

function printSummary(trip: TripRow, result: TripMatchResult, rows: GpsObservationRow[], dryRun: boolean): void {
  const reasons = new Map<string, number>();
  for (const skipped of result.skipped) reasons.set(skipped.reason, (reasons.get(skipped.reason) ?? 0) + 1);
  console.log(
    `Trip ${trip.id} (${trip.vehicle ?? 'unknown vehicle'}, ${trip.started_at ?? '?'}): ` +
    `points=${result.totalPoints} (used ${result.usedPoints}, ignored ${result.ignoredInaccurate} with accuracy > 40 m), ` +
    `matched points=${result.matchedPoints}, matched km=${result.matchedKm.toFixed(2)}, ` +
    `segments ${dryRun ? 'to write' : 'written'}=${rows.length}, skipped=${result.skipped.length}`,
  );
  for (const [reason, count] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`  skipped ${count}: ${reason}`);
  for (const row of rows) {
    console.log(
      `  ${row.segment_id}: ${row.travel_s} s over ${row.leg_length_m} m at ${row.observed_at}` +
      `${row.length_ok ? '' : ' (length_ok=false)'}`,
    );
  }
}

async function main(): Promise<void> {
  const { dryRun, tripId } = parseArgs(process.argv.slice(2));
  const request = supabase(env('SUPABASE_URL').replace(/\/+$/, ''), env('SUPABASE_SERVICE_KEY'));
  const select = 'select=id,vehicle,started_at,ended_at,point_count,processed_at';
  const trips = await request(tripId
    ? `trips?${select}&id=eq.${tripId}`
    : `trips?${select}&ended_at=not.is.null&processed_at=is.null&order=ended_at.asc`) as TripRow[];
  if (!Array.isArray(trips)) throw new Error('Supabase returned an invalid trips list.');
  if (tripId && trips.length === 0) throw new Error(`Trip ${tripId} not found.`);
  if (trips.length === 0) {
    console.log('No finished, unprocessed trips.');
    return;
  }

  const index = buildSegmentIndex(loadMatchableSegments());
  let written = 0;
  for (const trip of trips) {
    if (!trip.ended_at) {
      console.log(`Trip ${trip.id} has not ended yet; skipped.`);
      continue;
    }
    const points = await loadPoints(request, trip.id);
    const result = matchTrip(points, index);
    const rows = observationRows(trip, result);
    printSummary(trip, result, rows, dryRun);
    if (dryRun) continue;
    // Reprocessing replaces this trip's earlier GPS rows instead of duplicating them.
    await request(`observations?trip_id=eq.${trip.id}&source=eq.gps`, { method: 'DELETE', headers: { prefer: 'return=minimal' } });
    for (let start = 0; start < rows.length; start += INSERT_BATCH) {
      await request('observations', {
        method: 'POST',
        headers: { prefer: 'return=minimal' },
        body: JSON.stringify(rows.slice(start, start + INSERT_BATCH)),
      });
    }
    await request(`trips?id=eq.${trip.id}`, {
      method: 'PATCH',
      headers: { prefer: 'return=minimal' },
      body: JSON.stringify({ processed_at: new Date().toISOString() }),
    });
    written += rows.length;
  }
  console.log(dryRun
    ? `Dry run: ${trips.length} trip(s) matched; nothing written.`
    : `Processed ${trips.length} trip(s); wrote ${written} observation row(s).`);
}

main().catch((error: unknown) => {
  console.error(`process-trips failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
});
