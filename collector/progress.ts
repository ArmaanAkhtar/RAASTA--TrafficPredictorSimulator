import type { RouteLegGroup } from './chains';
import type { Segment } from '../src/lib/types';

export interface RouteProgressPoint {
  point: {
    latitude: number;
    longitude: number;
  };
  distanceInMeters: number;
  travelTimeInSeconds: number;
}

export interface SegmentProgressMeasurement {
  segment: Segment;
  travelTimeSeconds: number | null;
  legLengthMeters: number | null;
  noTrafficSeconds: number | null;
  trafficDelaySeconds: number | null;
  lengthOk: boolean;
  skipped: boolean;
  skipReason?: string;
}

const MAX_BOUNDARY_DISTANCE_M = 40;
const EARTH_RADIUS_M = 6_371_000;

function distanceMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const latitudeDelta = radians(b.latitude - a.latitude);
  const longitudeDelta = radians(b.longitude - a.longitude);
  const latitudeA = radians(a.latitude);
  const latitudeB = radians(b.latitude);
  const haversine = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(latitudeA) * Math.cos(latitudeB) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(haversine));
}

function nearestProgressIndex(
  boundary: readonly [number, number],
  progress: RouteProgressPoint[],
): { index: number; distanceM: number } {
  const coordinate = { latitude: boundary[0], longitude: boundary[1] };
  let nearest = { index: -1, distanceM: Infinity };
  progress.forEach((point, index) => {
    const distanceM = distanceMeters(coordinate, point.point);
    if (distanceM < nearest.distanceM) nearest = { index, distanceM };
  });
  return nearest;
}

export function splitProgressMeasurements(
  groups: RouteLegGroup[],
  progress: RouteProgressPoint[],
  totalRouteLengthM: number,
  noTrafficTravelTimeSeconds: number | null,
): SegmentProgressMeasurement[] {
  if (!Array.isArray(progress) || progress.length < 2) {
    throw new Error('TomTom response has no usable progress array; cannot split route travel times by segment.');
  }
  const measurements: SegmentProgressMeasurement[] = [];
  for (const group of groups) {
    const segment = group.recordSegment;
    if (!segment) continue;

    const start = nearestProgressIndex(group.fromLatLon, progress);
    const end = nearestProgressIndex(group.toLatLon, progress);
    if (start.distanceM > MAX_BOUNDARY_DISTANCE_M || end.distanceM > MAX_BOUNDARY_DISTANCE_M) {
      measurements.push({
        segment,
        travelTimeSeconds: null,
        legLengthMeters: null,
        noTrafficSeconds: null,
        trafficDelaySeconds: null,
        lengthOk: false,
        skipped: true,
        skipReason: `route progress boundary farther than ${MAX_BOUNDARY_DISTANCE_M} m`,
      });
      continue;
    }
    if (end.index <= start.index) {
      measurements.push({
        segment,
        travelTimeSeconds: null,
        legLengthMeters: null,
        noTrafficSeconds: null,
        trafficDelaySeconds: null,
        lengthOk: false,
        skipped: true,
        skipReason: 'route progress segment boundaries are not in travel order',
      });
      continue;
    }

    const startPoint = progress[start.index]!;
    const endPoint = progress[end.index]!;
    const legLengthMeters = endPoint.distanceInMeters - startPoint.distanceInMeters;
    const travelTimeSeconds = endPoint.travelTimeInSeconds - startPoint.travelTimeInSeconds;
    if (!Number.isFinite(legLengthMeters) || legLengthMeters <= 0 ||
      !Number.isFinite(travelTimeSeconds) || travelTimeSeconds < 0) {
      measurements.push({
        segment,
        travelTimeSeconds: null,
        legLengthMeters: null,
        noTrafficSeconds: null,
        trafficDelaySeconds: null,
        lengthOk: false,
        skipped: true,
        skipReason: 'route progress has invalid cumulative distance or travel time',
      });
      continue;
    }

    const lengthOk = Math.abs(legLengthMeters / segment.lengthM - 1) <= 0.2;
    // Per-segment free-flow time is approximated from the chain summary and distance share.
    const noTrafficSeconds = noTrafficTravelTimeSeconds !== null && totalRouteLengthM > 0
      ? noTrafficTravelTimeSeconds * (legLengthMeters / totalRouteLengthM)
      : null;
    measurements.push({
      segment,
      travelTimeSeconds,
      legLengthMeters,
      noTrafficSeconds,
      trafficDelaySeconds: noTrafficSeconds === null
        ? null
        : Math.max(0, travelTimeSeconds - noTrafficSeconds),
      lengthOk,
      skipped: false,
    });
  }
  return measurements;
}
