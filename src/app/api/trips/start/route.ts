// POST /api/trips/start {recorderName, vehicle, deviceId, startedAt?} -> {tripId}
// Runs on the default Node.js runtime (cacheComponents does not allow a `runtime` export).
import { handleStartTrip, tripApiConfigFromEnv } from '@/lib/server/tripApi';

export async function POST(request: Request): Promise<Response> {
  return handleStartTrip(request, tripApiConfigFromEnv());
}
