// POST /api/trips/points {tripId, points: [{t, lat, lon, accuracy, speed, heading}]} (max 500 points)
import { handleTripPoints, tripApiConfigFromEnv } from '@/lib/server/tripApi';

export async function POST(request: Request): Promise<Response> {
  return handleTripPoints(request, tripApiConfigFromEnv());
}
