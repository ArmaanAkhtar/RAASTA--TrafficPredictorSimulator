// POST /api/trips/end {tripId, endedAt?}
import { handleEndTrip, tripApiConfigFromEnv } from '@/lib/server/tripApi';

export async function POST(request: Request): Promise<Response> {
  return handleEndTrip(request, tripApiConfigFromEnv());
}
