import type { RouteLegGroup } from '../chains';

export interface RouteLegResult {
  travelTimeSeconds: number;
  noTrafficSeconds: number | null;
  trafficDelaySeconds: number | null;
  lengthMeters: number;
}

export interface RouteResult {
  legs: RouteLegResult[];
  attempts: number;
  observedAt: string;
  summary?: {
    legsCount: number;
    totalLengthMeters: number;
    totalTravelTimeSeconds: number;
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
  const legs = groups.map((group) => {
    const segment = group.recordSegment ?? group.segments[0];
    const seed = segment?.id ?? `${group.fromLatLon.join(',')}:${group.toLatLon.join(',')}`;
    const lengthMeters = group.lengthM;
    const variation = 0.9 + (stableHash(seed) % 21) / 100;
    const freeFlowSpeedMps = 10 + (stableHash(`${seed}:speed`) % 51) / 10;
    const noTrafficSeconds = Math.round(lengthMeters / freeFlowSpeedMps);
    const travelTimeSeconds = Math.round(noTrafficSeconds * rushFactor * variation);
    return {
      travelTimeSeconds,
      noTrafficSeconds,
      trafficDelaySeconds: Math.max(0, travelTimeSeconds - noTrafficSeconds),
      lengthMeters,
    };
  });
  return { legs, attempts: 0, observedAt: observedAt.toISOString() };
}
