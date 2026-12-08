// Segments are fetched only by callers that explicitly request them (the debug view).
import type { Segment } from './types';

const SEGMENTS_URL = '/data/segments.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPoint(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 &&
    typeof value[0] === 'number' && Number.isFinite(value[0]) &&
    typeof value[1] === 'number' && Number.isFinite(value[1]);
}

function isSegment(value: unknown): value is Segment {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' &&
    typeof value.roadId === 'string' &&
    typeof value.roadName === 'string' &&
    (value.dir === 'A' || value.dir === 'B') &&
    (value.type === 'highway' || value.type === 'arterial') &&
    typeof value.lengthM === 'number' && Number.isFinite(value.lengthM) &&
    isPoint(value.from) && isPoint(value.to) &&
    isPoint(value.fromLatLon) && isPoint(value.toLatLon) &&
    typeof value.heading === 'number' && Number.isFinite(value.heading) &&
    Array.isArray(value.edgeIds) &&
    value.edgeIds.every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id >= 0);
}

let loaded: Promise<Segment[]> | null = null;
let byRoad = new Map<string, Segment[]>();
let byEdge = new Map<number, Segment>();

/** Fetch and validate the segment file once. */
export function getSegments(): Promise<Segment[]> {
  if (!loaded) {
    loaded = fetch(SEGMENTS_URL)
      .then((response) => {
        if (!response.ok) throw new Error(`${SEGMENTS_URL} could not be loaded (HTTP ${response.status}).`);
        return response.json() as Promise<unknown>;
      })
      .then((data) => {
        if (!Array.isArray(data) || !data.every(isSegment)) {
          throw new Error(`${SEGMENTS_URL} has an invalid segment format.`);
        }
        const segments = data;
        const roadIndex = new Map<string, Segment[]>();
        const edgeIndex = new Map<number, Segment>();
        for (const segment of segments) {
          const roadSegments = roadIndex.get(segment.roadId) ?? [];
          roadSegments.push(segment);
          roadIndex.set(segment.roadId, roadSegments);
          for (const edgeId of segment.edgeIds) {
            if (edgeIndex.has(edgeId)) throw new Error(`${SEGMENTS_URL} assigns directed edge ${edgeId} more than once.`);
            edgeIndex.set(edgeId, segment);
          }
        }
        byRoad = roadIndex;
        byEdge = edgeIndex;
        return segments;
      });
  }
  return loaded;
}

export async function segmentsForRoad(roadId: string): Promise<Segment[]> {
  await getSegments();
  return byRoad.get(roadId) ?? [];
}

export async function segmentOfEdge(edgeId: number): Promise<Segment | undefined> {
  await getSegments();
  return byEdge.get(edgeId);
}
