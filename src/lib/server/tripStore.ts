// Server-only Supabase access for trip logging. Imported only by src/app/api/trips/*/route.ts.
// The service key is read from the environment here and never sent to the browser.
import type { TripPoint, Vehicle } from '../tripLog';

if (typeof window !== 'undefined') {
  throw new Error('tripStore is server-only and must not be imported by client code.');
}

const REQUEST_TIMEOUT_MS = 8_000;

export interface TripRecord {
  id: string;
  started_at: string | null;
  ended_at: string | null;
}

export interface TripStore {
  createTrip(row: { device_id: string; recorder_name: string; vehicle: Vehicle; started_at: string }): Promise<string>;
  getTrip(tripId: string): Promise<TripRecord | null>;
  insertPoints(tripId: string, points: TripPoint[]): Promise<void>;
  countPoints(tripId: string): Promise<number>;
  endTrip(tripId: string, endedAt: string, pointCount: number): Promise<void>;
}

export class TripStoreError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
    this.name = 'TripStoreError';
  }
}

/** Supabase REST (PostgREST) implementation using the service role key. */
export function supabaseTripStore(baseUrl: string, serviceKey: string): TripStore {
  const root = baseUrl.replace(/\/+$/, '');
  const request = async (resource: string, init: RequestInit & { headers?: Record<string, string> }): Promise<Response> => {
    let response: Response;
    try {
      response = await fetch(`${root}/rest/v1/${resource}`, {
        ...init,
        headers: {
          apikey: serviceKey,
          authorization: `Bearer ${serviceKey}`,
          'content-type': 'application/json',
          ...init.headers,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        cache: 'no-store',
      });
    } catch (error) {
      throw new TripStoreError(`Supabase request failed: ${error instanceof Error ? error.name : 'network error'}`, null);
    }
    if (!response.ok) {
      const body = (await response.text().catch(() => '')).split(serviceKey).join('***').slice(0, 300);
      throw new TripStoreError(`Supabase ${init.method ?? 'GET'} ${resource.split('?')[0]} returned HTTP ${response.status}: ${body}`, response.status);
    }
    return response;
  };

  return {
    async createTrip(row) {
      const response = await request('trips?select=id', {
        method: 'POST',
        headers: { prefer: 'return=representation' },
        body: JSON.stringify(row),
      });
      const data: unknown = await response.json();
      const id = Array.isArray(data) && typeof data[0] === 'object' && data[0] !== null
        ? (data[0] as Record<string, unknown>).id
        : undefined;
      if (typeof id !== 'string') throw new TripStoreError('Supabase did not return the new trip id.', null);
      return id;
    },
    async getTrip(tripId) {
      const response = await request(`trips?select=id,started_at,ended_at&id=eq.${encodeURIComponent(tripId)}`, { method: 'GET' });
      const data: unknown = await response.json();
      if (!Array.isArray(data) || !data[0]) return null;
      return data[0] as TripRecord;
    },
    async insertPoints(tripId, points) {
      await request('trip_points', {
        method: 'POST',
        headers: { prefer: 'return=minimal' },
        body: JSON.stringify(points.map((point) => ({
          trip_id: tripId,
          t: point.t,
          lat: point.lat,
          lon: point.lon,
          accuracy_m: point.accuracy,
          speed_mps: point.speed,
          heading: point.heading,
        }))),
      });
    },
    async countPoints(tripId) {
      const response = await request(`trip_points?select=id&trip_id=eq.${encodeURIComponent(tripId)}`, {
        method: 'GET',
        headers: { prefer: 'count=exact', 'range-unit': 'items', range: '0-0' },
      });
      const total = Number(response.headers.get('content-range')?.split('/')[1]);
      if (!Number.isSafeInteger(total)) throw new TripStoreError('Supabase did not return a point count.', null);
      return total;
    },
    async endTrip(tripId, endedAt, pointCount) {
      await request(`trips?id=eq.${encodeURIComponent(tripId)}`, {
        method: 'PATCH',
        headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ ended_at: endedAt, point_count: pointCount }),
      });
    },
  };
}
