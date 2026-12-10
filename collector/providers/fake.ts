import type { RouteLeg, RouteResult } from '../legs';
import { parseTomTomLegSummaries } from './tomtom';

function stableHash(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

/** Offline stand-in for TomTom: builds a TomTom-shaped response with one summary per leg. */
export async function fetchFakeRoute(legs: RouteLeg[], observedAt = new Date()): Promise<RouteResult> {
  if (!legs.length) throw new Error('Cannot create a fake route for an empty leg list.');
  const hour = observedAt.getUTCHours();
  const rushFactor = hour >= 6 && hour <= 10 || hour >= 13 && hour <= 16 || hour >= 17 && hour <= 20 ? 1.65 : 1.25;

  const legResponses = legs.map((leg) => {
    const variation = 0.9 + (stableHash(leg.label) % 21) / 100;
    const freeFlowSpeedMps = 10 + (stableHash(`${leg.label}:speed`) % 51) / 10;
    const lengthInMeters = Math.round(leg.expectedLengthM * (0.95 + (stableHash(`${leg.label}:length`) % 11) / 100));
    const noTrafficTravelTimeInSeconds = Math.max(1, Math.round(lengthInMeters / freeFlowSpeedMps));
    const travelTimeInSeconds = Math.max(1, Math.round(noTrafficTravelTimeInSeconds * rushFactor * variation));
    return {
      summary: {
        lengthInMeters,
        travelTimeInSeconds,
        noTrafficTravelTimeInSeconds,
        trafficDelayInSeconds: travelTimeInSeconds - noTrafficTravelTimeInSeconds,
      },
      points: [leg.from, leg.to],
    };
  });
  const total = (key: 'lengthInMeters' | 'travelTimeInSeconds' | 'noTrafficTravelTimeInSeconds' | 'trafficDelayInSeconds') =>
    legResponses.reduce((sum, leg) => sum + leg.summary[key], 0);

  const summaries = parseTomTomLegSummaries({
    routes: [{
      summary: {
        lengthInMeters: total('lengthInMeters'),
        travelTimeInSeconds: total('travelTimeInSeconds'),
        noTrafficTravelTimeInSeconds: total('noTrafficTravelTimeInSeconds'),
        trafficDelayInSeconds: total('trafficDelayInSeconds'),
      },
      legs: legResponses,
    }],
  });
  return { legs: summaries, attempts: 0, observedAt: observedAt.toISOString() };
}
