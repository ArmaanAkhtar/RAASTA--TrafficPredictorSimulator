import { buildChains, groupChainSegments, splitLegGroups } from '../collector/chains';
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
const groups = groupChainSegments(mixedChain);
report(
  'Short segments have no observation and suppress the combined neighboring leg',
  groups.length === 2 && groups[0]?.recordSegment === null &&
    groups[0]?.segments.map((segment) => segment.id).join(',') === 'long-before-short,short' &&
    groups[1]?.recordSegment?.id === 'long-after-short',
);

const shortPrefix = groupChainSegments([
  makeSegment('short-prefix', 0, 100, 100),
  makeSegment('long-after-prefix', 100, 700, 600),
]);
report(
  'A short prefix is merged into a leg that is not attributed to the long segment',
  shortPrefix.length === 1 && shortPrefix[0]?.recordSegment === null,
);

const longGroups = Array.from({ length: 151 }, (_, index) => {
  const segment = makeSegment(`segment-${index}`, index * 500, (index + 1) * 500, 500);
  return { segments: [segment], recordSegment: segment };
});
const chunks = splitLegGroups(longGroups);
report(
  'Long routes split at the 150-waypoint limit',
  chunks.length === 2 && chunks[0]?.length === 149 && chunks[1]?.length === 2,
);

console.log(`${failures === 0 ? 'All collector checks passed.' : `${failures} collector check(s) failed.`}`);
if (failures > 0) process.exitCode = 1;
