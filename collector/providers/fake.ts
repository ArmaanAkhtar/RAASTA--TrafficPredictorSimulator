import type { RouteLegGroup } from '../chains';
import type { RouteProgressPoint } from '../progress';
import { parseTomTomRoute } from './tomtom';

export interface RouteResult {
  progress: RouteProgressPoint[];
  attempts: number;
  observedAt: string;
  summary: {
    legsCount: number;
    totalLengthMeters: number;
    totalTravelTimeSeconds: number;
    noTrafficTravelTimeSeconds: number | null;
  };
}

function stableHash(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

export async function fetchFakeRoute(groups: RouteLegGroup[], observedAt = new Date()): Promise<RouteResult> {
  const hour = observedAt.getUTCHours();
  const rushFactor = hour >= 6 && hour <= 10 || hour >= 13 && hour <= 16 || hour >= 17 && hour <= 20 ? 1.65 : 1.25;
  const first = groups[0];
  if (!first) throw new Error('Cannot create a fake route for an empty segment group.');

  const points = [{ latitude: first.fromLatLon[0], longitude: first.fromLatLon[1] }];
  const progress: Array<{ pointIndex: number; distanceInMeters?: number; travelTimeInSeconds?: number }> = [];
  let totalLengthMeters = 0;
  let totalTravelTimeSeconds = 0;
  let noTrafficTravelTimeSeconds = 0;
  let pointIndex = 0;
  for (const group of groups) {
    const seed = group.recordSegment?.id ?? group.segments[0]?.id ??
      `${group.fromLatLon.join(',')}:${group.toLatLon.join(',')}`;
    const variation = 0.9 + (stableHash(seed) % 21) / 100;
    const freeFlowSpeedMps = 10 + (stableHash(`${seed}:speed`) % 51) / 10;
    const noTrafficSeconds = Math.max(1, Math.round(group.lengthM / freeFlowSpeedMps));
    const travelTimeSeconds = Math.max(1, Math.round(noTrafficSeconds * rushFactor * variation));
    totalLengthMeters += group.lengthM;
    noTrafficTravelTimeSeconds += noTrafficSeconds;
    totalTravelTimeSeconds += travelTimeSeconds;
    points.push({ latitude: group.toLatLon[0], longitude: group.toLatLon[1] });
    pointIndex += 1;
    progress.push(pointIndex % 2 === 0
      ? { pointIndex, travelTimeInSeconds: totalTravelTimeSeconds }
      : { pointIndex, distanceInMeters: totalLengthMeters });
  }

  const route = parseTomTomRoute({
    routes: [{
      summary: {
        lengthInMeters: totalLengthMeters,
        travelTimeInSeconds: totalTravelTimeSeconds,
        noTrafficTravelTimeInSeconds: noTrafficTravelTimeSeconds,
      },
      legs: [{ points }],
      progress,
    }],
  });
  return {
    progress: route.progress,
    attempts: 0,
    observedAt: observedAt.toISOString(),
    summary: {
      legsCount: groups.length,
      totalLengthMeters: route.lengthMeters,
      totalTravelTimeSeconds: route.travelTimeSeconds,
      noTrafficTravelTimeSeconds: route.noTrafficTravelTimeSeconds,
    },
  };
}
