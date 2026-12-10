import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalRoadName } from '../src/lib/roadNames';
import { parseRoadGraphBinary, type DirectedGraph } from '../src/lib/roadGraph';
import type { Segment } from '../src/lib/types';
import { fetchJson } from './http';
import {
  buildChains,
  buildEndpointChains,
  groupChainSegments,
  type RoadChain,
} from './chains';
import { segmentGeometry } from './geometry';
import {
  buildRouteLegs,
  executeRouteJob,
  observationRowsForLegs,
  splitLegsIntoRequests,
  type FallbackState,
  type JobOutcome,
  type ObservationRow,
  type RouteJob,
} from './legs';
import { fetchFakeRoute } from './providers/fake';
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

interface WeatherRow {
  observed_at: string;
  temp_c: number | null;
  precip_mm: number | null;
  rain_mm: number | null;
}

interface RoadFeature {
  id?: string;
  name?: string;
  type?: string;
  lengthM?: number;
}

interface RoadFeatureCollection {
  features?: Array<{ properties?: RoadFeature }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArgs(args: string[]): {
  dryRun: boolean;
  limit: number | null;
  verbose: boolean;
  diagnose: boolean;
  saveSample: boolean;
  perSegment: boolean;
} {
  let dryRun = false;
  let limit: number | null = null;
  let verbose = false;
  let diagnose = false;
  let saveSample = false;
  let perSegment = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--verbose') {
      verbose = true;
    } else if (arg === '--diagnose') {
      diagnose = true;
    } else if (arg === '--save-sample') {
      saveSample = true;
    } else if (arg === '--per-segment') {
      perSegment = true;
    } else if (arg === '--limit') {
      const value = Number(args[index + 1]);
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('--limit requires a positive integer.');
      limit = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dryRun, limit, verbose, diagnose, saveSample, perSegment };
}

function loadSegments(): Segment[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(SEGMENTS_PATH, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('public/data/segments.json must contain an array.');
  return parsed as Segment[];
}

function normalizeRoadName(name: string): string {
  return canonicalRoadName(name).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findRoadCandidates(requestedNames: string[]): void {
  const parsed: unknown = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'roads.geojson'), 'utf8'));
  if (!isRecord(parsed) || !Array.isArray(parsed.features)) throw new Error('roads.geojson must contain a FeatureCollection.');
  const features = (parsed as RoadFeatureCollection).features ?? [];
  for (const requested of requestedNames) {
    const requestedTokens = (normalizeRoadName(requested).match(/[a-z]{4,}/g) ?? [])
      .filter((token) => !['road', 'highway', 'main', 'sir', 'shah'].includes(token));
    const candidates = features.flatMap((feature) => {
      const road = feature.properties;
      if (!road?.name) return [];
      const key = normalizeRoadName(road.name);
      if (!key) return [];
      const tokenMatches = requestedTokens.filter((token) => key.includes(token)).length;
      const motorwayAlias = requested === 'Super Highway' && key.includes('hyderabad');
      return tokenMatches > 0 || motorwayAlias ? [road] : [];
    });
    console.log(`Similar roads to "${requested}":`);
    if (!candidates.length) {
      console.log('  no candidates in roads.geojson');
      continue;
    }
    for (const road of candidates) {
      console.log(`  ${road.name} | ${road.type ?? 'unknown'} | ${typeof road.lengthM === 'number' ? `${road.lengthM} m` : 'length unknown'}`);
    }
  }
}

function loadGraph(): DirectedGraph {
  const buffer = fs.readFileSync(GRAPH_PATH);
  const graph = parseRoadGraphBinary(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
  if (!graph) throw new Error('public/data/road_graph.bin has an unsupported or invalid format.');
  return graph;
}

/**
 * Per-leg mode: one request per chain (split at 150 locations), one leg per segment.
 * Per-segment mode: one request per observable segment.
 * Requests without any observable segment are not planned.
 */
function makeRouteJobs(chains: RoadChain[], graph: DirectedGraph, perSegment: boolean): RouteJob[] {
  const geometryBySegment = new Map<string, ReturnType<typeof segmentGeometry>>();
  const geometryFor = (segment: Segment) => {
    let geometry = geometryBySegment.get(segment.id);
    if (!geometry) {
      geometry = segmentGeometry(segment, graph);
      geometryBySegment.set(segment.id, geometry);
    }
    return geometry;
  };
  const jobs: RouteJob[] = [];
  chains.forEach((chain, chainIndex) => {
    const chainLabel = `chain ${chainIndex + 1} (${chain.roadName} ${chain.dir})`;
    const legs = buildRouteLegs(groupChainSegments(chain.segments, chain.links), geometryFor);
    if (perSegment) {
      for (const leg of legs) {
        if (leg.segment) jobs.push({ chainIndex, label: chainLabel, mode: 'per-segment', legs: [leg] });
      }
      return;
    }
    const parts = splitLegsIntoRequests(legs);
    parts.forEach((part, partIndex) => {
      if (!part.some((leg) => leg.segment)) return;
      jobs.push({
        chainIndex,
        label: parts.length > 1 ? `${chainLabel} part ${partIndex + 1}/${parts.length}` : chainLabel,
        mode: 'per-leg',
        legs: part,
      });
    });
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

function roadDirectionKey(roadName: string, dir: Segment['dir']): string {
  return `${normalizeRoadName(roadName)}|${dir}`;
}

function reportChainBreaks(title: string, chains: RoadChain[], roads: string[]): void {
  const byRoadDirection = new Map<string, RoadChain[]>();
  for (const chain of chains) {
    const key = roadDirectionKey(chain.roadName, chain.dir);
    const list = byRoadDirection.get(key) ?? [];
    list.push(chain);
    byRoadDirection.set(key, list);
  }
  console.log(`${title} chain diagnostic:`);
  for (const road of roads) {
    for (const dir of ['A', 'B'] as const) {
      const key = roadDirectionKey(road, dir);
      const roadChains = byRoadDirection.get(key) ?? [];
      console.log(`  ${road} ${dir}: ${roadChains.length} chain(s)`);
      if (roadChains.length <= 1) continue;
      for (const chain of roadChains.slice(0, -1)) {
      const end = chain.segments[chain.segments.length - 1];
      if (!end) continue;
      const next = roadChains
        .filter((candidate) => candidate !== chain)
        .map((candidate) => ({
          start: candidate.segments[0],
          gapM: candidate.segments[0] ? Math.hypot(
            end.to[0] - candidate.segments[0].from[0],
            end.to[1] - candidate.segments[0].from[1],
          ) : Infinity,
        }))
        .filter((candidate) => candidate.start)
        .sort((a, b) => a.gapM - b.gapM)[0];
      if (!next?.start) continue;
      const reason = title.startsWith('Before')
        ? next.gapM <= 1
          ? 'legacy ordering left a <=1 m endpoint pair split'
          : next.gapM <= 50
            ? 'old endpoint tolerance rejected a join allowed by the 50 m rule'
            : next.gapM <= 300
              ? 'old endpoint tolerance; a directed graph path <=300 m may connect it'
              : 'gap exceeds 300 m, so neither the 50 m nor <=300 m path rule can join it'
        : next.gapM <= 50
          ? 'unpaired endpoints are within 50 m (competing/ambiguous continuation)'
          : next.gapM > 300
            ? 'gap exceeds 300 m, so no allowed directed path can connect it'
            : 'no directed same-road/slip-road path <=300 m was found';
      console.log(`    break ${end.id} -> ${next.start.id}: gap ${next.gapM.toFixed(1)} m; ${reason}`);
      }
    }
  }
}

function reportBeforeAfter(before: RoadChain[], after: RoadChain[], roads: string[]): void {
  const countByKey = (chains: RoadChain[]) => {
    const counts = new Map<string, number>();
    for (const chain of chains) {
      const key = roadDirectionKey(chain.roadName, chain.dir);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const beforeCounts = countByKey(before);
  const afterCounts = countByKey(after);
  console.log('Chains per priority road/direction before -> after:');
  for (const road of roads) {
    for (const dir of ['A', 'B'] as const) {
      const key = roadDirectionKey(road, dir);
      console.log(`  ${road} ${dir}: ${beforeCounts.get(key) ?? 0} -> ${afterCounts.get(key) ?? 0}`);
    }
  }
  console.log(`Total chains: ${before.length} -> ${after.length}`);
}

function isWithinCityRadius(segment: Segment, radiusM: number): boolean {
  return Math.hypot(segment.from[0], segment.from[1]) <= radiusM &&
    Math.hypot(segment.to[0], segment.to[1]) <= radiusM;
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
): Promise<unknown> {
  const headers = new Headers(supabaseHeaders(serviceKey));
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  return fetchJson('supabase', new URL(`/rest/v1/${resource}`, baseUrl), {
    ...init,
    headers,
  });
}

async function createRun(baseUrl: string, key: string, startedAt: string): Promise<number> {
  const data = await supabaseRequest(baseUrl, key, 'collector_runs?select=id', {
    method: 'POST',
    headers: { prefer: 'return=representation' },
    body: JSON.stringify({ started_at: startedAt }),
  });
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
  diagnose: boolean,
): Promise<void> {
  for (let start = 0; start < rows.length; start += OBSERVATION_BATCH_SIZE) {
    const batch = rows.slice(start, start + OBSERVATION_BATCH_SIZE);
    await supabaseRequest(baseUrl, key, 'observations', {
      method: 'POST',
      headers: { prefer: 'return=minimal' },
      body: JSON.stringify(batch),
    });
    onBatchInserted(batch.length);
    if (diagnose) console.log(`Inserted observation batch: ${Math.min(start + batch.length, rows.length)}/${rows.length}`);
  }
}

async function fetchWeather(): Promise<WeatherRow> {
  const observedAt = new Date().toISOString();
  const data = await fetchJson('open-meteo', WEATHER_URL);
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
): { rows: ObservationRow[]; mismatches: Map<string, number>; errors: string[] } {
  const rows: ObservationRow[] = [];
  const mismatches = new Map<string, number>();
  const errors: string[] = [];
  for (const outcome of outcomes) {
    for (const { legs, result } of outcome.results) {
      let legRows: ObservationRow[];
      try {
        legRows = observationRowsForLegs(legs, result.legs, result.observedAt, runId);
      } catch (error) {
        errors.push(`${outcome.job.label}: ${error instanceof Error ? error.message : 'could not match TomTom legs.'}`);
        continue;
      }
      for (const row of legRows) {
        if (!row.length_ok) {
          const roadName = legs.find((leg) => leg.segment?.id === row.segment_id)?.segment?.roadName ?? 'unknown';
          mismatches.set(roadName, (mismatches.get(roadName) ?? 0) + 1);
        }
      }
      rows.push(...legRows);
    }
  }
  return { rows, mismatches, errors };
}

function reportSkippedSegments(
  chains: ReturnType<typeof buildChains>,
  diagnose: boolean,
): { count: number; byRoad: Record<string, number> } {
  const skipped: Segment[] = chains.flatMap((chain) => chain.segments.filter((segment) => segment.lengthM < 400));
  const byRoad: Record<string, number> = {};
  for (const segment of skipped) {
    byRoad[segment.roadName] = (byRoad[segment.roadName] ?? 0) + 1;
    if (diagnose) {
      console.log(`Skipped short segment (no observation): ${segment.roadName} ${segment.dir} ${segment.id} (${segment.lengthM.toFixed(1)} m)`);
    }
  }
  return { count: skipped.length, byRoad };
}

async function run(): Promise<void> {
  const { dryRun, limit, verbose, diagnose, saveSample, perSegment } = parseArgs(process.argv.slice(2));
  if (!Number.isSafeInteger(MAX_REQUESTS_PER_DAY) || MAX_REQUESTS_PER_DAY < RUNS_PER_DAY) {
    throw new Error(`MAX_REQUESTS_PER_DAY must be at least ${RUNS_PER_DAY} to allow one request per run.`);
  }

  const priorityRoads: unknown = JSON.parse(fs.readFileSync(PRIORITY_ROADS_PATH, 'utf8'));
  if (!Array.isArray(priorityRoads) || !priorityRoads.every((name) => typeof name === 'string')) {
    throw new Error('collector/priority_roads.json must contain an array of road names.');
  }
  if (diagnose) {
    findRoadCandidates(['Tariq Road', 'Sir Shah Suleman Road', 'Abul Hasan Isphahani Road', 'Super Highway']);
  }
  const segments = loadSegments();
  const priorityNames = priorityRoads as string[];
  const availableNames = new Set(segments.map((segment) => normalizeRoadName(segment.roadName)));
  const selectedRoadNames = new Set(priorityNames.map(normalizeRoadName));
  const unmatchedNames = priorityNames.filter((name) => !availableNames.has(normalizeRoadName(name)));
  if (diagnose) {
    for (const name of unmatchedNames) console.log(`Priority road not found in segments.json: ${name}`);
  }

  const motorwayName = normalizeRoadName('Karachi - Hyderabad Motorway');
  const selectedSegments = segments.filter((segment) =>
    selectedRoadNames.has(normalizeRoadName(segment.roadName)) &&
    (normalizeRoadName(segment.roadName) !== motorwayName || isWithinCityRadius(segment, 25_000)),
  );
  const graph = loadGraph();
  const beforeChains = buildEndpointChains(selectedSegments);
  if (diagnose) reportChainBreaks('Before (old endpoint tolerance)', beforeChains, priorityNames);
  const chains = buildChains(selectedSegments, graph);
  if (diagnose) {
    reportChainBreaks('After (graph-aware joins)', chains, priorityNames);
    reportBeforeAfter(beforeChains, chains, priorityNames);
  }
  const chosenChains = limit === null ? chains : chains.slice(0, limit);
  const allJobs = makeRouteJobs(chosenChains, graph, perSegment);
  const runTime = new Date();
  const selectedJobs = pickJobsForRun(allJobs, runTime);
  const selectedChainCount = new Set(selectedJobs.map((job) => job.chainIndex)).size;
  const estimatedRequestsPerDay = Math.min(allJobs.length, REQUESTS_PER_RUN) * RUNS_PER_DAY;
  const runsToCoverAllChains = allJobs.length === 0 ? 0 : Math.ceil(allJobs.length / REQUESTS_PER_RUN);
  const averageObservationIntervalMinutes = allJobs.length === 0
    ? 0
    : Math.max(24 * 60 / RUNS_PER_DAY, allJobs.length * (24 * 60 / RUNS_PER_DAY) / REQUESTS_PER_RUN);

  if (diagnose) {
    console.log(`Chains: ${chains.length}${limit === null ? '' : ` (${chosenChains.length} selected by --limit)`}`);
    console.log(`Requests per run: ${selectedJobs.length} selected / ${REQUESTS_PER_RUN} budget maximum`);
    console.log(`Runs to cover all chains once: ${runsToCoverAllChains}`);
    console.log(`Average interval between observations of the same segment: ${averageObservationIntervalMinutes.toFixed(1)} minutes`);
    console.log(`Estimated requests per day: ${estimatedRequestsPerDay} (at 72 scheduled runs)`);
    console.log(`Coverage this run: ${selectedChainCount}/${chosenChains.length} chains; ${selectedJobs.length}/${allJobs.length} route requests`);
  }

  const skippedReport = reportSkippedSegments(chains, diagnose);
  const dryRunRows: ObservationRow[] = [];
  const mismatchCounts = new Map<string, number>();
  const failures: string[] = [];
  const budgetSkippedSegments: string[] = [];
  let perLegRejection: string | null = null;
  let requestsAttempted = 0;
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
        if (diagnose) console.error(`Weather not recorded: ${message}`);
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
    let sampleSaved = false;
    const saveTomTomSample = (data: unknown) => {
      if (sampleSaved) return;
      const fixtureDirectory = path.join(ROOT, 'collector', 'fixtures');
      fs.mkdirSync(fixtureDirectory, { recursive: true });
      fs.writeFileSync(
        path.join(fixtureDirectory, 'tomtom-sample.json'),
        `${JSON.stringify(data, null, 2)}\n`,
        'utf8',
      );
      sampleSaved = true;
      console.log('Saved a redacted TomTom response to collector/fixtures/tomtom-sample.json.');
    };
    const fallbackState: FallbackState = { perLegRejected: null };
    const outcomes = await mapConcurrent(selectedJobs, 3, async (job): Promise<JobOutcome> => {
      const outcome = await executeRouteJob(job, (legs, mode) => dryRun
        ? fetchFakeRoute(legs, runTime)
        : fetchTomTomRoute(legs, mode, tomtomKey, reserveRequest, {
          diagnose,
          verbose,
          saveSample: saveSample ? saveTomTomSample : undefined,
        }), fallbackState);
      if (outcome.perLegRejection) {
        console.warn(`${job.label}: TomTom rejected the per-leg request (HTTP 400); falling back to per-segment requests.`);
        if (diagnose || verbose) console.warn(`  ${outcome.perLegRejection}`);
      }
      if (verbose) {
        for (const { mode, legs, result } of outcome.results) {
          const first = result.legs[0];
          console.log(
            `${job.label}: ${mode} response legs=${result.legs.length}/${legs.length}` +
            (first ? `, first leg length=${first.lengthMeters} m, travelTimeInSeconds=${first.travelTimeSeconds}` : ''),
          );
        }
      }
      return outcome;
    });

    const { rows, mismatches, errors: matchErrors } = makeObservationRows(outcomes, runId);
    for (const [roadName, count] of mismatches) mismatchCounts.set(roadName, count);
    dryRunRows.push(...rows);
    perLegRejection = fallbackState.perLegRejected;
    for (const outcome of outcomes) {
      failures.push(...outcome.errors);
      budgetSkippedSegments.push(...outcome.budgetSkipped);
      requestsAttempted += outcome.requestsAttempted;
      for (const error of outcome.errors) console.error(`Route request failed: ${error}`);
    }
    failures.push(...matchErrors);
    for (const error of matchErrors) console.error(`Route legs not recorded: ${error}`);
    if (budgetSkippedSegments.length) {
      console.warn(`Request budget exhausted: ${budgetSkippedSegments.length} segment(s) not requested this run.`);
    }

    if (dryRun && diagnose) {
      console.log(`Dry run: would make ${selectedJobs.length} TomTom ${perSegment ? 'per-segment' : 'per-leg'} route request(s); no external APIs or database writes.`);
      console.log(`Would insert ${rows.length} observation row(s) and 1 weather row.`);
      console.log('Sample observation rows:');
      console.log(JSON.stringify(dryRunRows.slice(0, 5).map((row) => {
        const segment = segments.find((item) => item.id === row.segment_id);
        return { ...row, road_name: segment?.roadName ?? 'unknown' };
      }), null, 2));
    } else if (!dryRun) {
      if (weather) {
        await supabaseRequest(baseUrl, serviceKey, 'weather', {
          method: 'POST',
          headers: { prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(weather),
        });
      }
      await insertObservations(baseUrl, serviceKey, rows, (count) => {
        insertedObservationCount += count;
      }, diagnose);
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
    requestMode: perSegment ? 'per-segment' : 'per-leg',
    perLegRejection,
    budgetSkippedSegments,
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

  if (diagnose) {
    for (const [roadName, count] of mismatchCounts) {
      console.log(`Leg length mismatches for ${roadName}: ${count}`);
    }
  }
  const observationsWritten = dryRun ? 0 : insertedObservationCount;
  const dryRunNote = dryRun ? ` (dry-run; ${dryRunRows.length} observations planned)` : '';
  console.log(
    `Collector summary: chains=${selectedChainCount}/${chosenChains.length}, ` +
    `requests=${dryRun ? `${selectedJobs.length} planned` : `${requestsAttempted} made`}` +
    `${perLegRejection ? ' (per-leg rejected; per-segment fallback)' : ''}, ` +
    `observations written=${observationsWritten}${dryRunNote}, failures=${failureCount}`,
  );
  if (fatalError) throw fatalError;
  if (!dryRun && requestsAttempted > 0 && failureCount / requestsAttempted > 0.3) {
    throw new Error(`More than 30% of route requests failed (${failureCount}/${requestsAttempted}).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((error: unknown) => {
    console.error(`collector failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  });
}
