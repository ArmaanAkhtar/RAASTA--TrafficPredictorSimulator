import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildChains, groupChainSegments } from '../collector/chains';
import { toLatLon } from '../collector/geometry';
import {
  buildRouteLegs,
  observationRowsForLegs,
  routeLocations,
  sameLatLon,
  splitLegsIntoRequests,
  type LatLon,
} from '../collector/legs';
import { fetchFakeRoute } from '../collector/providers/fake';
import { parseTomTomLegSummaries } from '../collector/providers/tomtom';
import type { Pt, Segment } from '../src/lib/types';

function latLonPair(point: Pt): [number, number] {
  const { latitude, longitude } = toLatLon(point);
  return [latitude, longitude];
}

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
    fromLatLon: latLonPair([start, 0]),
    toLatLon: latLonPair([end, 0]),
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

// Straight-line geometry with a vertex every 10 m, standing in for road-graph geometry.
const lineGeometry = (segment: Segment): Pt[] => {
  const steps = Math.max(1, Math.round(Math.abs(segment.to[0] - segment.from[0]) / 10));
  return Array.from({ length: steps + 1 }, (_, index) => [
    segment.from[0] + (segment.to[0] - segment.from[0]) * index / steps,
    segment.from[1] + (segment.to[1] - segment.from[1]) * index / steps,
  ] as Pt);
};
const haversine = (a: LatLon, b: LatLon) => {
  const rad = (degrees: number) => degrees * Math.PI / 180;
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(h));
};

const legSegments = [
  makeSegment('leg-a', 0, 500, 500),
  makeSegment('leg-short', 500, 600, 100),
  makeSegment('leg-b', 640, 1440, 800),
];
const legChain = buildChains(legSegments)[0]!;
const legs = buildRouteLegs(groupChainSegments(legChain.segments, legChain.links), lineGeometry);
report(
  'Every segment (and gap connector) is one leg; legs share their boundary locations',
  legs.length === 4 &&
    legs.map((leg) => leg.segment?.id ?? null).join(',') === 'leg-a,,,leg-b' &&
    legs.every((leg, index) => index === 0 || sameLatLon(leg.from, legs[index - 1]!.to)) &&
    routeLocations(legs).length === 5,
);
report(
  "Each leg's supporting points start at the leg start and end at the leg end",
  legs.every((leg) =>
    leg.supportingPoints.length >= 2 &&
    sameLatLon(leg.supportingPoints[0]!, leg.from) &&
    sameLatLon(leg.supportingPoints[leg.supportingPoints.length - 1]!, leg.to)),
);
const longLegPoints = legs[3]!.supportingPoints;
const interiorGaps = longLegPoints.slice(1, -1).map((point, index) => haversine(longLegPoints[index]!, point));
report(
  'Leg supporting points are thinned to about one point per 50 m of segment geometry',
  longLegPoints.length >= 15 && longLegPoints.length <= 18 &&
    interiorGaps.every((gap) => gap >= 45 && gap <= 55),
);

const manyLegs = buildRouteLegs(
  groupChainSegments(Array.from({ length: 320 }, (_, index) =>
    makeSegment(`many-${index}`, index * 500, (index + 1) * 500, 500))),
  lineGeometry,
);
const requests = splitLegsIntoRequests(manyLegs);
report(
  'Chains over 150 locations split into contiguous requests of at most 150 locations',
  requests.length === 3 &&
    requests.every((request) => routeLocations(request).length <= 150) &&
    requests.reduce((count, request) => count + request.length, 0) === 320 &&
    requests.every((request, index) => index === 0 ||
      sameLatLon(request[0]!.from, requests[index - 1]![requests[index - 1]!.length - 1]!.to)),
);

const legSummary = (lengthMeters: number, travelTimeSeconds: number) => ({
  lengthMeters,
  travelTimeSeconds,
  noTrafficTravelTimeSeconds: travelTimeSeconds - 10,
  trafficDelaySeconds: 10,
});
const rows = observationRowsForLegs(
  legs,
  [legSummary(590, 60), legSummary(100, 9), legSummary(40, 4), legSummary(1000, 90)],
  '2026-12-10T00:00:00.000Z',
  7,
);
report(
  'Leg summaries map to their own segment; short segments and connectors get no row',
  rows.length === 2 &&
    rows[0]?.segment_id === 'leg-a' && rows[0].travel_s === 60 && rows[0].no_traffic_s === 50 &&
    rows[0].traffic_delay_s === 10 && rows[0].leg_length_m === 590 && rows[0].run_id === 7 &&
    rows[1]?.segment_id === 'leg-b' && rows[1].travel_s === 90,
);
report(
  'length_ok is true within ±20% of the segment length and false outside it',
  rows[0]?.length_ok === true && rows[1]?.length_ok === false &&
    [959, 641].every((length) => observationRowsForLegs([legs[3]!], [legSummary(length, 90)], 'x', null)[0]?.length_ok === true) &&
    [961, 639].every((length) => observationRowsForLegs([legs[3]!], [legSummary(length, 90)], 'x', null)[0]?.length_ok === false),
);
let legCountError = '';
try {
  observationRowsForLegs(legs, [legSummary(2200, 200)], 'x', null);
} catch (error) {
  legCountError = error instanceof Error ? error.message : '';
}
report('A leg count different from the requested legs fails clearly', legCountError.includes('1 leg(s) for 4 requested leg(s)'));

const parsedLegs = parseTomTomLegSummaries({
  routes: [{
    summary: { lengthInMeters: 900, travelTimeInSeconds: 100 },
    legs: [
      { summary: { lengthInMeters: 500, travelTimeInSeconds: 60, noTrafficTravelTimeInSeconds: 45, trafficDelayInSeconds: 15 } },
      { summary: { lengthInMeters: 400, travelTimeInSeconds: 40 } },
    ],
  }],
});
report(
  'TomTom legs[i].summary is parsed per leg; missing free-flow fields become null',
  parsedLegs.length === 2 && parsedLegs[0]?.travelTimeSeconds === 60 &&
    parsedLegs[0].noTrafficTravelTimeSeconds === 45 && parsedLegs[0].trafficDelaySeconds === 15 &&
    parsedLegs[0].lengthMeters === 500 && parsedLegs[1]?.noTrafficTravelTimeSeconds === null &&
    parsedLegs[1].trafficDelaySeconds === null,
);
let missingSummaryRejected = false;
try {
  parseTomTomLegSummaries({ routes: [{ legs: [{ points: [] }] }] });
} catch {
  missingSummaryRejected = true;
}
report('A leg without a usable summary is rejected', missingSummaryRejected);

async function main(): Promise<void> {
  const fakeRoute = await fetchFakeRoute(legs, new Date('2026-12-10T08:00:00Z'));
  report(
    'Fake provider returns one TomTom-shaped leg summary per requested leg',
    fakeRoute.legs.length === legs.length &&
      fakeRoute.legs.every((leg) => leg.travelTimeSeconds >= (leg.noTrafficTravelTimeSeconds ?? Infinity)),
  );

  const tomtomFixturePath = path.join(process.cwd(), 'collector', 'fixtures', 'tomtom-sample.json');
  if (fs.existsSync(tomtomFixturePath)) {
    let fixtureParsed = false;
    try {
      const fixture: unknown = JSON.parse(fs.readFileSync(tomtomFixturePath, 'utf8'));
      fixtureParsed = parseTomTomLegSummaries(fixture).length >= 1;
    } catch {
      fixtureParsed = false;
    }
    report('Saved TomTom sample fixture parses when present', fixtureParsed);
  }

  console.log(`${failures === 0 ? 'All collector checks passed.' : `${failures} collector check(s) failed.`}`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Collector test failed.');
  process.exitCode = 1;
});
