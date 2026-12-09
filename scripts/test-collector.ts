import { buildChains, groupChainSegments, splitLegGroups } from '../collector/chains';
import type { Pt, Segment } from '../src/lib/types';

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

const longGroups = Array.from({ length: 151 }, (_, index) => {
  const segment = makeSegment(`segment-${index}`, index * 500, (index + 1) * 500, 500);
  return {
    segments: [segment],
    recordSegment: segment,
    fromLatLon: segment.fromLatLon,
    toLatLon: segment.toLatLon,
    lengthM: segment.lengthM,
    geometry: [] as Pt[],
  };
});
const chunks = splitLegGroups(longGroups);
report(
  'Long routes split at the 150-waypoint limit',
  chunks.length === 2 && chunks[0]?.length === 149 && chunks[1]?.length === 2,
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

console.log(`${failures === 0 ? 'All collector checks passed.' : `${failures} collector check(s) failed.`}`);
if (failures > 0) process.exitCode = 1;
