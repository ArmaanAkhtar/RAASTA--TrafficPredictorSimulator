import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildChains, groupChainSegments } from '../collector/chains';
import { splitProgressMeasurements, type RouteProgressPoint } from '../collector/progress';
import { parseTomTomRoute } from '../collector/providers/tomtom';
import type { Segment } from '../src/lib/types';

function makeSegment(id: string, start: number, end: number, lengthM: number, dir: Segment['dir'] = 'A'): Segment {
  return {
    id,
    roadId: 'road-1',
    roadName: 'Test Road',
    dir,
    type: 'arterial',
    lengthM,
    from: [start, 0],
    to: [end, 0],
    fromLatLon: [24.86, 67 + start / 100000],
    toLatLon: [24.86, 67 + end / 100000],
    heading: 90,
    edgeIds: [],
  };
}

let failures = 0;
function report(name: string, passed: boolean): void {
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
  if (!passed) failures += 1;
}

const connected = [
  makeSegment('second', 500, 1000, 500),
  makeSegment('gap', 2000, 2500, 500),
  makeSegment('first', 0, 500, 500),
  makeSegment('reverse', 0, -500, 500, 'B'),
];
const chains = buildChains(connected);
report(
  'Road/direction segments form separate connected end-to-start chains',
  chains.length === 3 && chains.some((chain) => chain.segments.map((segment) => segment.id).join(',') === 'first,second'),
);

const mixedChain = [
  makeSegment('long-before-short', 0, 500, 500),
  makeSegment('short', 500, 600, 100),
  makeSegment('long-after-short', 600, 1200, 600),
];
report(
  'A short segment does not split a continuous road chain',
  buildChains(mixedChain).length === 1,
);
const groups = groupChainSegments(mixedChain);
report(
  'Short segments stay in the chain as their own unobserved route leg',
  groups.length === 3 && groups[0]?.recordSegment?.id === 'long-before-short' &&
    groups[1]?.recordSegment === null && groups[1]?.segments[0]?.id === 'short' &&
    groups[2]?.recordSegment?.id === 'long-after-short',
);

const shortPrefix = groupChainSegments([
  makeSegment('short-prefix', 0, 100, 100),
  makeSegment('long-after-prefix', 100, 700, 600),
]);
report(
  'A short prefix remains an unobserved leg before the measured segment',
  shortPrefix.length === 2 && shortPrefix[0]?.recordSegment === null &&
    shortPrefix[1]?.recordSegment?.id === 'long-after-prefix',
);

const continuousFaisal = [
  makeSegment('faisal-a-1', 0, 500, 500),
  makeSegment('faisal-a-2', 500, 1000, 500),
  makeSegment('faisal-a-3', 1000, 1500, 500),
  makeSegment('faisal-b-1', 0, -500, 500, 'B'),
  makeSegment('faisal-b-2', -500, -1000, 500, 'B'),
  makeSegment('faisal-b-3', -1000, -1500, 500, 'B'),
].map((segment) => ({ ...segment, roadName: 'Shahrah-e-Faisal' }));
const faisalChains = buildChains(continuousFaisal);
const faisalA = faisalChains.filter((chain) => chain.dir === 'A').length;
const faisalB = faisalChains.filter((chain) => chain.dir === 'B').length;
report(
  'A continuous Shahrah-e-Faisal has at most two chains per direction',
  faisalA <= 2 && faisalB <= 2,
);

const nearGapChain = buildChains([
  makeSegment('near-before', 0, 500, 500),
  makeSegment('near-after', 540, 1040, 500),
]);
const nearGap = nearGapChain[0];
const nearGapGroups = nearGap ? groupChainSegments(nearGap.segments, nearGap.links) : [];
report(
  'Endpoints within 50 m join with an unobserved connector leg',
  nearGapChain.length === 1 && nearGap?.links[0]?.reason === 'within-50m' &&
    nearGapGroups.length === 3 && nearGapGroups[1]?.recordSegment === null &&
    nearGapGroups[1]?.lengthM === 40,
);

const progressSegments = [
  makeSegment('progress-a', 0, 500, 500),
  makeSegment('progress-b', 500, 1000, 800),
  makeSegment('progress-c', 1000, 1500, 500),
  makeSegment('progress-missing', 1500, 2000, 500),
];
const routeProgress: RouteProgressPoint[] = [
  { point: { latitude: 24.86, longitude: 67 }, distanceInMeters: 0, travelTimeInSeconds: 0 },
  { point: { latitude: 24.86, longitude: 67.005 }, distanceInMeters: 480, travelTimeInSeconds: 90 },
  { point: { latitude: 24.86, longitude: 67.01 }, distanceInMeters: 1050, travelTimeInSeconds: 200 },
  { point: { latitude: 24.86, longitude: 67.015 }, distanceInMeters: 1600, travelTimeInSeconds: 330 },
];
const progressMeasurements = splitProgressMeasurements(
  groupChainSegments(progressSegments),
  routeProgress,
  1600,
  100,
);
const firstMeasurement = progressMeasurements[0];
const mismatchMeasurement = progressMeasurements[1];
const missingBoundaryMeasurement = progressMeasurements[3];
report(
  'Route progress splits per-segment times and lengths and estimates delay',
  firstMeasurement?.travelTimeSeconds === 90 &&
    firstMeasurement.legLengthMeters === 480 &&
    firstMeasurement.lengthOk &&
    firstMeasurement.noTrafficSeconds === 30 &&
    firstMeasurement.trafficDelaySeconds === 60,
);
report(
  'A segment outside the 20% length tolerance remains measurable but is marked invalid',
  mismatchMeasurement?.travelTimeSeconds === 110 &&
    mismatchMeasurement.legLengthMeters === 570 &&
    !mismatchMeasurement.lengthOk &&
    !mismatchMeasurement.skipped,
);
report(
  'A segment boundary farther than 40 m is skipped',
  missingBoundaryMeasurement?.skipped === true &&
    missingBoundaryMeasurement.lengthOk === false &&
    missingBoundaryMeasurement.travelTimeSeconds === null,
);
const withinLimitOffset = 35 / (111_320 * Math.cos(24.86 * Math.PI / 180));
const beyondLimitOffset = 41 / (111_320 * Math.cos(24.86 * Math.PI / 180));
const boundaryCheck = (id: string, offset: number) => {
  const segment = makeSegment(id, 0, 500, 500);
  const group = groupChainSegments([segment])[0]!;
  return splitProgressMeasurements(
    [{ ...group, fromLatLon: [24.86, 67 + offset] }],
    routeProgress.slice(0, 2),
    480,
    30,
  )[0]!;
};
report(
  'A boundary within 40 m is accepted and one beyond 40 m is rejected',
  boundaryCheck('within-40m', withinLimitOffset).skipped === false &&
    boundaryCheck('beyond-40m', beyondLimitOffset).skipped === true,
);

const sparseTomTomProgress = parseTomTomRoute({
  routes: [{
    summary: {
      lengthInMeters: 400,
      travelTimeInSeconds: 40,
      noTrafficTravelTimeInSeconds: 30,
    },
    legs: [{
      points: Array.from({ length: 5 }, (_, index) => ({
        latitude: 24.86 + index * 0.001,
        longitude: 67,
      })),
    }],
    progress: [
      { pointIndex: 1, travelTimeInSeconds: 10 },
      { pointIndex: 3, distanceInMeters: 300 },
    ],
  }],
});
const near = (actual: number | undefined, expected: number) =>
  actual !== undefined && Math.abs(actual - expected) < 0.1;
report(
  'Sparse TomTom progress interpolates time by geometry distance and uses summary endpoints',
  sparseTomTomProgress.progress.length === 5 &&
    sparseTomTomProgress.progress[0]?.distanceInMeters === 0 &&
    sparseTomTomProgress.progress[0]?.travelTimeInSeconds === 0 &&
    near(sparseTomTomProgress.progress[1]?.travelTimeInSeconds, 10) &&
    near(sparseTomTomProgress.progress[2]?.travelTimeInSeconds, 20) &&
    near(sparseTomTomProgress.progress[3]?.travelTimeInSeconds, 30) &&
    sparseTomTomProgress.progress[4]?.distanceInMeters === 400 &&
    sparseTomTomProgress.progress[4]?.travelTimeInSeconds === 40,
);

const tomtomFixturePath = path.join(process.cwd(), 'collector', 'fixtures', 'tomtom-sample.json');
if (fs.existsSync(tomtomFixturePath)) {
  let fixtureParsed = false;
  try {
    const fixture: unknown = JSON.parse(fs.readFileSync(tomtomFixturePath, 'utf8'));
    fixtureParsed = parseTomTomRoute(fixture).progress.length >= 2;
  } catch {
    fixtureParsed = false;
  }
  report('Saved TomTom sample fixture parses when present', fixtureParsed);
}

console.log(`${failures === 0 ? 'All collector checks passed.' : `${failures} collector check(s) failed.`}`);
if (failures > 0) process.exitCode = 1;
