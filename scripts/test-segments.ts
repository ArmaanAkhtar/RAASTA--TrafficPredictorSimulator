/**
 * Run: npx tsx scripts/test-segments.ts
 * Validates generated directed segment membership and stable IDs.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildSegments, loadInputs } from './build-segments';

const outputPath = path.join(process.cwd(), 'public', 'data', 'segments.json');
const { graph, roads } = loadInputs();
const segments = buildSegments(graph, roads);
const repeated = buildSegments(graph, roads);
const roadById = new Map(roads.map((road) => [road.id, road]));
const eligibleRoadIds = new Set(roads.map((road) => road.id));
const edgeById = new Map(graph.dedges.map((edge) => [edge.id, edge]));
const segmentIds = segments.map((segment) => segment.id);
const repeatedIds = repeated.map((segment) => segment.id);

let failures = 0;
function report(name: string, passed: boolean, detail = ''): void {
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!passed) failures += 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const pointsNear = (a: readonly number[], b: readonly number[]) =>
  Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0)) <= 0.2;
const hasNeighbor = (segment: (typeof segments)[number]) => segments.some((other) =>
  other !== segment &&
  other.roadId === segment.roadId &&
  other.dir === segment.dir &&
  (pointsNear(other.to, segment.from) || pointsNear(segment.to, other.from)),
);
const lengthsValid = segments.every((segment) => {
  const road = roadById.get(segment.roadId);
  const hasIndivisibleLongEdge = segment.edgeIds.some((edgeId) => (edgeById.get(edgeId)?.len ?? 0) > 2500);
  const lengthInRange = segment.lengthM <= 2500.01 || hasIndivisibleLongEdge;
  const minimumLengthMet = segment.lengthM >= 399.99 || road?.lengthM < 400 || !hasNeighbor(segment);
  return !!road && lengthInRange && minimumLengthMet;
});
report(
  'Segment lengths are 400–2500 m except isolated short pieces and indivisible long edges',
  lengthsValid,
  `${segments.filter((segment) => segment.lengthM < 400).length} short, ${segments.filter((segment) => segment.lengthM > 2500).length} long`,
);

const membership = new Map<number, number>();
for (const segment of segments) {
  for (const edgeId of segment.edgeIds) membership.set(edgeId, (membership.get(edgeId) ?? 0) + 1);
}
const expectedEdgeIds = graph.dedges
  .filter((edge) => edge.roadId !== null && eligibleRoadIds.has(edge.roadId))
  .map((edge) => edge.id);
const expectedEdgeSet = new Set(expectedEdgeIds);
const everyEdgeOnce = expectedEdgeIds.every((edgeId) => membership.get(edgeId) === 1) &&
  [...membership.keys()].every((edgeId) => expectedEdgeSet.has(edgeId));
report(
  'Every highway/arterial directed edge belongs to exactly one segment',
  everyEdgeOnce,
  `${expectedEdgeIds.length} directed edges checked`,
);
const noDuplicateEdges = [...membership.values()].every((count) => count === 1);
report('No directed edge belongs to two segments', noDuplicateEdges);

report(
  'Two in-memory builds produce identical IDs',
  JSON.stringify(segmentIds) === JSON.stringify(repeatedIds),
  `${segmentIds.length} IDs compared`,
);

const twoWayRoadIds = new Set(
  graph.dedges
    .filter((edge) => edge.roadId !== null && eligibleRoadIds.has(edge.roadId) && edge.main && edge.twoWay)
    .map((edge) => edge.roadId),
);
const twoWayRoadsValid = [...twoWayRoadIds].every((roadId) => {
  const dirs = new Set(segments.filter((segment) => segment.roadId === roadId).map((segment) => segment.dir));
  return dirs.has('A') && dirs.has('B');
});
report('Every two-way main road has segments in both directions', twoWayRoadsValid, `${twoWayRoadIds.size} roads checked`);

const faisalRoad = roads.find((road) => road.name === 'Shahrah-e-Faisal');
const faisalDirs = new Set(
  segments.filter((segment) => segment.roadId === faisalRoad?.id).map((segment) => segment.dir),
);
report(
  'Shahrah-e-Faisal has dir A and dir B segments',
  faisalDirs.has('A') && faisalDirs.has('B'),
);

let diskMatches = false;
if (fs.existsSync(outputPath)) {
  const data: unknown = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
  if (Array.isArray(data)) {
    const diskIds: string[] = [];
    for (const entry of data) if (isRecord(entry) && typeof entry.id === 'string') diskIds.push(entry.id);
    diskMatches = diskIds.length === data.length && JSON.stringify(diskIds) === JSON.stringify(segmentIds);
  }
}
report('public/data/segments.json matches the current builder output', diskMatches);

console.log(`\n${failures === 0 ? 'All segment checks passed.' : `${failures} segment check(s) failed.`}`);
if (failures > 0) process.exitCode = 1;
