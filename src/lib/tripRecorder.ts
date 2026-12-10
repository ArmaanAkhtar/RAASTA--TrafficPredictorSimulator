// Client-side state for the /record page: settings and the active trip live in localStorage so
// a trip interrupted by closing the tab can be resumed or finished on the next visit.
import {
  distanceM,
  shouldKeepPoint,
  trailingWithinRadius,
  TRIP_LIMITS,
  uploadableCount,
  validateTripPoint,
  type TripPoint,
  type Vehicle,
} from './tripLog';

const SETTINGS_KEY = 'raasta.record.settings.v1';
const ACTIVE_TRIP_KEY = 'raasta.record.activeTrip.v1';

export interface RecorderSettings {
  recorderName: string;
  token: string;
  vehicle: Vehicle;
  deviceId: string;
}

export interface ActiveTrip {
  tripId: string | null;
  startedAt: string;
  endedAt: string | null;
  vehicle: Vehicle;
  recorderName: string;
  /** 'finishing' once Stop was pressed: only the remaining upload and the end call are left. */
  phase: 'recording' | 'finishing';
  /** First fix, kept on this device only until the trip leaves 150 m around it. */
  startPoint: { lat: number; lon: number } | null;
  leftStart: boolean;
  /** Kept points not uploaded yet (the newest 150 m are held back until the trip moves on). */
  pending: TripPoint[];
  lastKept: TripPoint | null;
  uploadedCount: number;
  droppedCount: number;
  distanceM: number;
}

function readJson(key: string): unknown {
  try {
    const text = window.localStorage.getItem(key);
    return text ? JSON.parse(text) as unknown : null;
  } catch {
    return null;
  }
}

function newDeviceId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function loadSettings(): RecorderSettings | null {
  const value = readJson(SETTINGS_KEY);
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Partial<RecorderSettings>;
  if (typeof raw.recorderName !== 'string' || typeof raw.token !== 'string' ||
    (raw.vehicle !== 'car' && raw.vehicle !== 'bike') || typeof raw.deviceId !== 'string') {
    return null;
  }
  return raw as RecorderSettings;
}

export function saveSettings(settings: Omit<RecorderSettings, 'deviceId'> & { deviceId?: string }): RecorderSettings {
  const saved: RecorderSettings = { ...settings, deviceId: settings.deviceId ?? loadSettings()?.deviceId ?? newDeviceId() };
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved));
  return saved;
}

export function loadActiveTrip(): ActiveTrip | null {
  const value = readJson(ACTIVE_TRIP_KEY);
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Partial<ActiveTrip>;
  if (typeof raw.startedAt !== 'string' || !Array.isArray(raw.pending) ||
    (raw.phase !== 'recording' && raw.phase !== 'finishing')) {
    return null;
  }
  return raw as ActiveTrip;
}

export function saveActiveTrip(trip: ActiveTrip | null): void {
  try {
    if (trip) window.localStorage.setItem(ACTIVE_TRIP_KEY, JSON.stringify(trip));
    else window.localStorage.removeItem(ACTIVE_TRIP_KEY);
  } catch {
    // Storage full or blocked: the trip continues in memory.
  }
}

export function newTrip(settings: RecorderSettings, now = new Date()): ActiveTrip {
  return {
    tripId: null,
    startedAt: now.toISOString(),
    endedAt: null,
    vehicle: settings.vehicle,
    recorderName: settings.recorderName,
    phase: 'recording',
    startPoint: null,
    leftStart: false,
    pending: [],
    lastKept: null,
    uploadedCount: 0,
    droppedCount: 0,
    distanceM: 0,
  };
}

/** Apply one GPS fix: 3 s / 15 m keep rule, accuracy filter, and the 150 m start trim. */
export function addFix(trip: ActiveTrip, point: TripPoint): ActiveTrip {
  if (trip.phase !== 'recording' || !shouldKeepPoint(trip.lastKept, point)) return trip;
  const next: ActiveTrip = {
    ...trip,
    lastKept: point,
    distanceM: trip.distanceM + (trip.lastKept ? distanceM(trip.lastKept, point) : 0),
  };
  if (trip.leftStart) return { ...next, pending: [...trip.pending, point] };
  const startPoint = trip.startPoint ?? { lat: point.lat, lon: point.lon };
  if (distanceM(startPoint, point) <= TRIP_LIMITS.privacyTrimM) return { ...next, startPoint };
  // First point beyond 150 m of the start: forget the start location, begin uploading.
  return { ...next, startPoint: null, leftStart: true, pending: [point] };
}

/** Stop recording: discard the newest 150 m (privacy) and mark the trip for its final upload. */
export function finishTrip(trip: ActiveTrip, now = new Date()): ActiveTrip {
  if (trip.phase === 'finishing') return trip;
  return {
    ...trip,
    phase: 'finishing',
    endedAt: trip.endedAt ?? now.toISOString(),
    pending: trip.pending.slice(0, trip.pending.length - trailingWithinRadius(trip.pending)),
    startPoint: null,
  };
}

export type SyncResult =
  | { kind: 'ok'; message: string; finished: boolean }
  | { kind: 'offline' | 'unauthorized' | 'error'; message: string };

type Update = (change: (trip: ActiveTrip) => ActiveTrip | null) => void;

async function postJson(path: string, token: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-team-token': token },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
}

async function errorText(response: Response): Promise<string> {
  try {
    const data = await response.json() as { error?: unknown };
    return typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

/**
 * Upload what can be uploaded. With `final`, the newest 150 m are discarded, everything else is
 * uploaded and the trip is ended. Reads and writes the trip through get/update so GPS fixes that
 * arrive during the upload are not lost.
 */
export async function syncTrip(
  get: () => ActiveTrip | null,
  update: Update,
  settings: RecorderSettings,
  final: boolean,
): Promise<SyncResult> {
  try {
    if (final) update((trip) => finishTrip(trip));
    let trip = get();
    if (!trip) return { kind: 'ok', message: 'No active trip.', finished: true };

    if (!trip.tripId) {
      if (trip.phase === 'finishing' && trip.pending.length === 0) {
        update(() => null);
        return { kind: 'ok', message: 'Trip too short: nothing was more than 150 m from both its start and end, so nothing was uploaded.', finished: true };
      }
      if (trip.pending.length === 0) return { kind: 'ok', message: 'Waiting until you are 150 m from the start.', finished: false };
      const response = await postJson('/api/trips/start', settings.token, {
        recorderName: trip.recorderName,
        vehicle: trip.vehicle,
        deviceId: settings.deviceId,
        startedAt: trip.startedAt,
      });
      if (response.status === 401) return { kind: 'unauthorized', message: 'Team token was rejected. Check it in Settings.' };
      if (!response.ok) return { kind: 'error', message: `Could not start the trip: ${await errorText(response)}` };
      const { tripId } = await response.json() as { tripId?: unknown };
      if (typeof tripId !== 'string') return { kind: 'error', message: 'Server did not return a trip id.' };
      update((current) => ({ ...current, tripId }));
      trip = get();
      if (!trip?.tripId) return { kind: 'error', message: 'Trip was cleared during upload.' };
    }

    let notice = '';
    while (true) {
      const current = get();
      if (!current?.tripId) break;
      const ready = current.phase === 'finishing' ? current.pending.length : uploadableCount(current.pending);
      if (ready === 0) break;
      const chunk = current.pending.slice(0, Math.min(ready, TRIP_LIMITS.maxPointsPerUpload));
      const now = Date.now();
      const valid = chunk.filter((point) => validateTripPoint(point, now).ok);
      let accepted = 0;
      if (valid.length) {
        const response = await postJson('/api/trips/points', settings.token, { tripId: current.tripId, points: valid });
        if (response.status === 401) return { kind: 'unauthorized', message: 'Team token was rejected. Check it in Settings.' };
        if (response.status >= 500) return { kind: 'error', message: `Upload failed, will retry: ${await errorText(response)}` };
        if (response.ok) accepted = valid.length;
        else notice = `Some points were rejected: ${await errorText(response)}`;
      }
      update((latest) => ({
        ...latest,
        pending: latest.pending.slice(chunk.length),
        uploadedCount: latest.uploadedCount + accepted,
        droppedCount: latest.droppedCount + chunk.length - accepted,
      }));
    }

    const after = get();
    if (!after || after.phase !== 'finishing' || !after.tripId) {
      return { kind: 'ok', message: notice || 'Uploaded.', finished: false };
    }
    const response = await postJson('/api/trips/end', settings.token, { tripId: after.tripId, endedAt: after.endedAt ?? undefined });
    if (response.status === 401) return { kind: 'unauthorized', message: 'Team token was rejected. Check it in Settings.' };
    if (!response.ok && response.status !== 404) {
      return { kind: 'error', message: `Could not finish the trip, will retry: ${await errorText(response)}` };
    }
    const total = after.uploadedCount;
    update(() => null);
    return { kind: 'ok', message: `Trip saved: ${total} points uploaded.`, finished: true };
  } catch {
    return { kind: 'offline', message: 'Offline. Points are kept on this phone and will upload when you are back online.' };
  }
}
