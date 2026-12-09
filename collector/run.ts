import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalRoadName } from '../src/lib/roadNames';
import { parseRoadGraphBinary, type DirectedGraph } from '../src/lib/roadGraph';
import type { Segment } from '../src/lib/types';
import { buildChains, groupChainSegments, splitLegGroups, type RouteLegGroup } from './chains';
import { joinGeometries, segmentGeometry, thinPoints, toLatLon } from './geometry';
import { fetchFakeRoute, type RouteLegResult } from './providers/fake';
import { fetchTomTomRoute } from './providers/tomtom';

const ROOT = process.cwd();
const SEGMENTS_PATH = path.join(ROOT, 'public', 'data', 'segments.json');
const GRAPH_PATH = path.join(ROOT, 'public', 'data', 'road_graph.bin');
const PRIORITY_ROADS_PATH = path.join(ROOT, 'collector', 'priority_roads.json');
const MAX_REQUESTS_PER_DAY = Number.parseInt(process.env.MAX_REQUESTS_PER_DAY ?? '2200', 10);
const RUNS_PER_DAY = 72;
const REQUESTS_PER_RUN = Math.floor(MAX_REQUESTS_PER_DAY / RUNS_PER_DAY);
const OBSERVATION_BATCH_SIZE = 500;
const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=24.86&longitude=67.01&current=temperature_2m,precipitation,rain&timezone=UTC';

interface RouteJob {
  chainIndex: number;
  groups: RouteLegGroup[];
  supportingPoints: Array<{ latitude: number; longitude: number }>;
}

interface ObservationRow {
  segment_id: string;
  observed_at: string;
  run_id: number | null;
  travel_s: number;
  no_traffic_s: number | null;
  traffic_delay_s: number | null;
  leg_length_m: number;
  length_ok: boolean;
}

interface WeatherRow {
  observed_at: string;
  temp_c: number | null;
  precip_mm: number | null;
  rain_mm: number | null;
}

interface JobOutcome {
  job: RouteJob;
  legs: RouteLegResult[] | null;
  observedAt: string;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArgs(args: string[]): { dryRun: boolean; limit: number | null } {
  let dryRun = false;
  let limit: number | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--limit') {
      const value = Number(args[index + 1]);
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('--limit requires a positive integer.');
      limit = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dryRun, limit };
}

function loadSegments(): Segment[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(SEGMENTS_PATH, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('public/data/segments.json must contain an array.');
  return parsed as Segment[];
}

function loadGraph(): DirectedGraph {
  const buffer = fs.readFileSync(GRAPH_PATH);
  const graph = parseRoadGraphBinary(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
  if (!graph) throw new Error('public/data/road_graph.bin has an unsupported or invalid format.');
  return graph;
}

function makeRouteJobs(chains: ReturnType<typeof buildChains>, graph: DirectedGraph): RouteJob[] {
  const geometryBySegment = new Map<string, ReturnType<typeof segmentGeometry>>();
  const jobs: RouteJob[] = [];
  chains.forEach((chain, chainIndex) => {
    const groups = groupChainSegments(chain.segments);
    for (const chunk of splitLegGroups(groups)) {
      const points = joinGeometries(chunk.flatMap((group) => group.segments.map((segment) => {
        let geometry = geometryBySegment.get(segment.id);
        if (!geometry) {
          geometry = segmentGeometry(segment, graph);
          geometryBySegment.set(segment.id, geometry);
        }
        return geometry;
      })));
      jobs.push({
        chainIndex,
        groups: chunk,
        supportingPoints: thinPoints(points).map(toLatLon),
      });
    }
  });
  return jobs;
}

function pickJobsForRun(jobs: RouteJob[], runTime: Date): RouteJob[] {
  if (jobs.length <= REQUESTS_PER_RUN) return jobs;
  if (REQUESTS_PER_RUN <= 0) return [];
  const slot = Math.floor(runTime.getTime() / (20 * 60 * 1000));
  const start = (slot * REQUESTS_PER_RUN) % jobs.length;
  return Array.from({ length: REQUESTS_PER_RUN }, (_, offset) => jobs[(start + offset) % jobs.length]!);
}

async function mapConcurrent<T, R>(items: T[], concurrency: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await task(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

function supabaseHeaders(serviceKey: string): HeadersInit {
  return {
    apikey: serviceKey,
    authorization: `Bearer ${serviceKey}`,
    'content-type': 'application/json',
  };
}

async function supabaseRequest(
  baseUrl: string,
  serviceKey: string,
  resource: string,
  init: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(new URL(`/rest/v1/${resource}`, baseUrl), {
      ...init,
      headers: { ...supabaseHeaders(serviceKey), ...init.headers },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error(`Supabase request to ${resource} failed due to a network error or timeout.`);
  }
  if (!response.ok) throw new Error(`Supabase request to ${resource} returned HTTP ${response.status}.`);
  return response;
}

async function createRun(baseUrl: string, key: string, startedAt: string): Promise<number> {
  const response = await supabaseRequest(baseUrl, key, 'collector_runs?select=id', {
    method: 'POST',
    headers: { prefer: 'return=representation' },
    body: JSON.stringify({ started_at: startedAt }),
  });
  const data: unknown = await response.json();
  if (!Array.isArray(data) || !isRecord(data[0]) || typeof data[0].id !== 'number') {
    throw new Error('Supabase did not return the new collector run id.');
  }
  return data[0].id;
}

async function insertObservations(
  baseUrl: string,
  key: string,
  rows: ObservationRow[],
  onBatchInserted: (count: number) => void,
): Promise<void> {
  for (let start = 0; start < rows.length; start += OBSERVATION_BATCH_SIZE) {
    const batch = rows.slice(start, start + OBSERVATION_BATCH_SIZE);
    await supabaseRequest(baseUrl, key, 'observations', {
      method: 'POST',
      headers: { prefer: 'return=minimal' },
      body: JSON.stringify(batch),
    });
    onBatchInserted(batch.length);
    console.log(`Inserted observation batch: ${Math.min(start + batch.length, rows.length)}/${rows.length}`);
  }
}

async function fetchWeather(): Promise<WeatherRow> {
  const observedAt = new Date().toISOString();
  let response: Response;
  try {
    response = await fetch(WEATHER_URL, { signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error('Open-Meteo request failed due to a network error or timeout.');
  }
  if (!response.ok) throw new Error(`Open-Meteo returned HTTP ${response.status}.`);
  const data: unknown = await response.json();
  if (!isRecord(data) || !isRecord(data.current)) throw new Error('Open-Meteo returned an invalid current-weather response.');
  const current = data.current;
  const asNullableNumber = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  return {
    observed_at: observedAt,
    temp_c: asNullableNumber(current.temperature_2m),
    precip_mm: asNullableNumber(current.precipitation),
    rain_mm: asNullableNumber(current.rain),
  };
}

function makeObservationRows(
  outcomes: JobOutcome[],
  runId: number | null,
): { rows: ObservationRow[]; mismatches: Map<string, number> } {
  const rows: ObservationRow[] = [];
  const mismatches = new Map<string, number>();
  for (const outcome of outcomes) {
    if (!outcome.legs) continue;
    outcome.job.groups.forEach((group, index) => {
      const segment = group.recordSegment;
      const leg = outcome.legs?.[index];
      if (!segment || !leg) return;
      const lengthOk = Math.abs(leg.lengthMeters / segment.lengthM - 1) <= 0.2;
      if (!lengthOk) {
        mismatches.set(segment.roadName, (mismatches.get(segment.roadName) ?? 0) + 1);
      }
      rows.push({
        segment_id: segment.id,
        observed_at: outcome.observedAt,
        run_id: runId,
        travel_s: leg.travelTimeSeconds,
        no_traffic_s: leg.noTrafficSeconds,
        traffic_delay_s: leg.trafficDelaySeconds,
        leg_length_m: leg.lengthMeters,
        length_ok: lengthOk,
      });
    });
  }
  return { rows, mismatches };
}

function reportSkippedSegments(chains: ReturnType<typeof buildChains>): { count: number; byRoad: Record<string, number> } {
  const skipped: Segment[] = chains.flatMap((chain) => chain.segments.filter((segment) => segment.lengthM < 400));
  const byRoad: Record<string, number> = {};
  for (const segment of skipped) {
    byRoad[segment.roadName] = (byRoad[segment.roadName] ?? 0) + 1;
    console.log(`Skipped short segment (no observation): ${segment.roadName} ${segment.dir} ${segment.id} (${segment.lengthM.toFixed(1)} m)`);
  }
  return { count: skipped.length, byRoad };
}

async function run(): Promise<void> {
  const { dryRun, limit } = parseArgs(process.argv.slice(2));
  if (!Number.isSafeInteger(MAX_REQUESTS_PER_DAY) || MAX_REQUESTS_PER_DAY < 0) {
    throw new Error('MAX_REQUESTS_PER_DAY must be a non-negative integer.');
  }

  const priorityRoads: unknown = JSON.parse(fs.readFileSync(PRIORITY_ROADS_PATH, 'utf8'));
  if (!Array.isArray(priorityRoads) || !priorityRoads.every((name) => typeof name === 'string')) {
    throw new Error('collector/priority_roads.json must contain an array of road names.');
  }
  const segments = loadSegments();
  const availableNames = new Set(segments.map((segment) => canonicalRoadName(segment.roadName)));
  const selectedRoadNames = new Set((priorityRoads as string[]).map(canonicalRoadName));
  const unmatchedNames = (priorityRoads as string[]).filter((name) => !availableNames.has(canonicalRoadName(name)));
  for (const name of unmatchedNames) console.log(`Priority road not found in segments.json: ${name}`);

  const selectedSegments = segments.filter((segment) => selectedRoadNames.has(canonicalRoadName(segment.roadName)));
  const chains = buildChains(selectedSegments);
  const chosenChains = limit === null ? chains : chains.slice(0, limit);
  const graph = loadGraph();
  const allJobs = makeRouteJobs(chosenChains, graph);
  const runTime = new Date();
  const selectedJobs = pickJobsForRun(allJobs, runTime);
  const selectedChainCount = new Set(selectedJobs.map((job) => job.chainIndex)).size;
  const estimatedRequestsPerDay = Math.min(allJobs.length, REQUESTS_PER_RUN) * RUNS_PER_DAY;

  console.log(`Chains: ${chains.length}${limit === null ? '' : ` (${chosenChains.length} selected by --limit)`}`);
  console.log(`Requests per run: ${selectedJobs.length} selected / ${REQUESTS_PER_RUN} budget maximum`);
  console.log(`Estimated requests per day: ${estimatedRequestsPerDay} (at 72 scheduled runs)`);
  console.log(`Coverage this run: ${selectedChainCount}/${chosenChains.length} chains; ${selectedJobs.length}/${allJobs.length} route requests`);

  const skippedReport = reportSkippedSegments(chains);
  const dryRunRows: ObservationRow[] = [];
  const mismatchCounts = new Map<string, number>();
  const failures: string[] = [];
  let weather: WeatherRow | null = null;
  let runId: number | null = null;
  let requestsUsed = 0;
  let insertedObservationCount = 0;
  let fatalError: Error | null = null;
  const dryRunStartedAt = runTime.toISOString();

  let baseUrl = '';
  let serviceKey = '';
  let tomtomKey = '';
  if (!dryRun) {
    baseUrl = env('SUPABASE_URL').replace(/\/+$/, '');
    serviceKey = env('SUPABASE_SERVICE_KEY');
    tomtomKey = env('TOMTOM_KEY');
    try {
      runId = await createRun(baseUrl, serviceKey, dryRunStartedAt);
    } catch (error) {
      throw error instanceof Error ? error : new Error('Could not create collector run record.');
    }
  }

  try {
    if (!dryRun) {
      try {
        weather = await fetchWeather();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Weather request failed.';
        console.error(`Weather not recorded: ${message}`);
        failures.push(`weather: ${message}`);
      }
    }

    let remainingRequestBudget = REQUESTS_PER_RUN;
    const reserveRequest = () => {
      if (remainingRequestBudget <= 0) return false;
      remainingRequestBudget -= 1;
      requestsUsed += 1;
      return true;
    };
    const outcomes = await mapConcurrent(selectedJobs, 3, async (job): Promise<JobOutcome> => {
      if (dryRun) {
        const result = await fetchFakeRoute(job.groups, runTime);
        return { job, legs: result.legs, observedAt: result.observedAt };
      }
      try {
        const result = await fetchTomTomRoute(job.groups, job.supportingPoints, tomtomKey, reserveRequest);
        return { job, legs: result.legs, observedAt: result.observedAt };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'TomTom route request failed.';
        failures.push(message);
        return { job, legs: null, observedAt: new Date().toISOString(), error: message };
      }
    });

    const { rows, mismatches } = makeObservationRows(outcomes, runId);
    for (const [roadName, count] of mismatches) mismatchCounts.set(roadName, count);
    dryRunRows.push(...rows);

    for (const outcome of outcomes) {
      if (outcome.error) console.error(`Route request failed (chain ${outcome.job.chainIndex + 1}): ${outcome.error}`);
    }
    if (dryRun) {
      console.log(`Dry run: would make ${selectedJobs.length} TomTom route request(s); no external APIs or database writes.`);
      console.log(`Would insert ${rows.length} observation row(s) and 1 weather row.`);
      console.log('Sample observation rows:');
      console.log(JSON.stringify(dryRunRows.slice(0, 5).map((row) => {
        const segment = segments.find((item) => item.id === row.segment_id);
        return { ...row, road_name: segment?.roadName ?? 'unknown' };
      }), null, 2));
    } else {
      if (weather) {
        await supabaseRequest(baseUrl, serviceKey, 'weather', {
          method: 'POST',
          headers: { prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(weather),
        });
      }
      await insertObservations(baseUrl, serviceKey, rows, (count) => {
        insertedObservationCount += count;
      });
    }
  } catch (error) {
    fatalError = error instanceof Error ? error : new Error('Collector failed unexpectedly.');
  }

  const finishedAt = new Date().toISOString();
  const failureCount = failures.filter((message) => !message.startsWith('weather: ')).length;
  const mismatchObject = Object.fromEntries([...mismatchCounts].sort(([a], [b]) => a.localeCompare(b)));
  const notes = JSON.stringify({
    coverage: { selectedChains: selectedChainCount, totalChains: chosenChains.length, selectedRequests: selectedJobs.length, totalRequests: allJobs.length },
    skippedShortSegments: skippedReport,
    lengthMismatchesByRoad: mismatchObject,
    unmatchedPriorityRoads: unmatchedNames,
    errors: failures,
    fatalError: fatalError?.message ?? null,
  });

  if (!dryRun && runId !== null) {
    try {
      await supabaseRequest(baseUrl, serviceKey, `collector_runs?id=eq.${runId}`, {
        method: 'PATCH',
        headers: { prefer: 'return=minimal' },
        body: JSON.stringify({
          finished_at: finishedAt,
          requests: requestsUsed,
          ok_legs: insertedObservationCount,
          failed_requests: failureCount,
          notes,
        }),
      });
    } catch (error) {
      fatalError = error instanceof Error ? error : new Error('Could not finalize collector run.');
    }
  }

  for (const [roadName, count] of mismatchCounts) {
    console.log(`Leg length mismatches for ${roadName}: ${count}`);
  }
  console.log(`Run complete: ${dryRunRows.length} observations, ${requestsUsed} HTTP request attempt(s), ${failureCount} failed route request(s).`);
  if (fatalError) throw fatalError;
  if (!dryRun && selectedJobs.length > 0 && failureCount / selectedJobs.length > 0.3) {
    throw new Error(`More than 30% of route requests failed (${failureCount}/${selectedJobs.length}).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((error: unknown) => {
    console.error(`collector failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  });
}
