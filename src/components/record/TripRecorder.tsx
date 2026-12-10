'use client';

// GPS trip recorder for the team (/record). Points are buffered in localStorage, uploaded every
// 30 s, and the first/last 150 m of each trip never leave the phone.
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { TRIP_LIMITS, type TripPoint, type Vehicle } from '@/lib/tripLog';
import {
  addFix,
  finishTrip,
  loadActiveTrip,
  loadSettings,
  newTrip,
  saveActiveTrip,
  saveSettings,
  syncTrip,
  type ActiveTrip,
  type RecorderSettings,
  type SyncResult,
} from '@/lib/tripRecorder';

const UPLOAD_INTERVAL_MS = 30_000;
const noopSubscribe = () => () => {};

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => value.toString().padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function formatClock(iso: string): string {
  return new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

function toTripPoint(position: GeolocationPosition): TripPoint {
  const { coords } = position;
  const optional = (value: number | null) => value === null || !Number.isFinite(value) ? null : value;
  return {
    t: new Date(position.timestamp).toISOString(),
    lat: Number(coords.latitude.toFixed(6)),
    lon: Number(coords.longitude.toFixed(6)),
    accuracy: Number(coords.accuracy.toFixed(1)),
    speed: optional(coords.speed),
    heading: optional(coords.heading),
  };
}

const SAFETY_NOTE = 'Start before you drive. Do not touch the phone while driving or riding. Keep the screen on.';

export default function TripRecorder() {
  // localStorage is only available in the browser; the static HTML renders the loading state.
  const isClient = useSyncExternalStore(noopSubscribe, () => true, () => false);
  return isClient ? <Recorder /> : <Shell><p className="text-sm text-[#8f9bb8]">Loading recorder...</p></Shell>;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="h-dvh w-full overflow-y-auto bg-[#0b1220] text-[#f6f2ea]">
      <div className="mx-auto flex min-h-full w-full max-w-md flex-col gap-4 px-4 pb-[calc(env(safe-area-inset-bottom)+24px)] pt-[calc(env(safe-area-inset-top)+16px)]">
        <header className="flex items-center justify-between gap-3">
          <div>
            <p className="raasta-section-label">Raasta team</p>
            <h1 className="text-xl font-semibold">Trip recorder</h1>
          </div>
          <Link href="/" className="raasta-button-secondary rounded-full px-3 py-2 text-xs font-medium">
            Back to map
          </Link>
        </header>
        {children}
      </div>
    </main>
  );
}

function Recorder() {
  const [settings, setSettings] = useState<RecorderSettings | null>(() => loadSettings());
  const [editingSettings, setEditingSettings] = useState(() => loadSettings() === null);
  const [trip, setTripState] = useState<ActiveTrip | null>(() => loadActiveTrip());
  const tripRef = useRef<ActiveTrip | null>(trip);
  const [watching, setWatching] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [status, setStatus] = useState<SyncResult | null>(null);
  const [wakeLockState, setWakeLockState] = useState<'unsupported' | 'active' | 'released' | 'idle'>(
    () => ('wakeLock' in navigator ? 'idle' : 'unsupported'),
  );
  const watchId = useRef<number | null>(null);
  const wakeLock = useRef<WakeLockSentinel | null>(null);
  const syncing = useRef(false);
  const rerun = useRef(false);

  const update = useCallback((change: (current: ActiveTrip) => ActiveTrip | null) => {
    const current = tripRef.current;
    if (!current) return;
    const next = change(current);
    tripRef.current = next;
    saveActiveTrip(next);
    setTripState(next);
  }, []);

  const runSync = useCallback(async () => {
    if (!settings || !tripRef.current) return;
    if (syncing.current) {
      // Run again once the current upload is done (e.g. Stop pressed during a periodic upload).
      rerun.current = true;
      return;
    }
    syncing.current = true;
    try {
      do {
        rerun.current = false;
        const final = tripRef.current?.phase === 'finishing';
        const result = await syncTrip(() => tripRef.current, update, settings, final);
        setStatus(result);
      } while (rerun.current && tripRef.current);
    } finally {
      syncing.current = false;
    }
  }, [settings, update]);

  const requestWakeLock = useCallback(async () => {
    if (!('wakeLock' in navigator)) return;
    try {
      wakeLock.current = await navigator.wakeLock.request('screen');
      setWakeLockState('active');
      wakeLock.current.addEventListener('release', () => setWakeLockState('released'));
    } catch {
      setWakeLockState('released');
    }
  }, []);

  const stopWatching = useCallback(() => {
    if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
    watchId.current = null;
    setWatching(false);
    void wakeLock.current?.release().catch(() => undefined);
    wakeLock.current = null;
  }, []);

  const startWatching = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setGpsError('This browser has no GPS access.');
      return;
    }
    setGpsError(null);
    watchId.current = navigator.geolocation.watchPosition(
      (position) => {
        const point = toTripPoint(position);
        setAccuracy(point.accuracy);
        setGpsError(null);
        update((current) => addFix(current, point));
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          setGpsError('Location permission denied. Allow location for this site in your browser settings.');
          stopWatching();
        } else {
          setGpsError(error.code === error.TIMEOUT ? 'Waiting for a GPS fix...' : 'GPS signal unavailable. Move to open sky.');
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 30_000 },
    );
    setWatching(true);
    void requestWakeLock();
  }, [requestWakeLock, stopWatching, update]);

  const start = () => {
    if (!settings) return;
    const created = newTrip(settings);
    tripRef.current = created;
    saveActiveTrip(created);
    setTripState(created);
    setStatus(null);
    startWatching();
  };

  const stop = () => {
    stopWatching();
    update((current) => finishTrip(current));
    void runSync();
  };

  // Clock for the live timer.
  const hasTrip = trip !== null;
  const finishing = trip?.phase === 'finishing';
  useEffect(() => {
    if (!hasTrip) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasTrip]);

  // Periodic upload, and an immediate retry when the phone comes back online.
  useEffect(() => {
    if (!hasTrip) return;
    const sync = () => void runSync();
    const timer = window.setInterval(sync, UPLOAD_INTERVAL_MS);
    window.addEventListener('online', sync);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', sync);
    };
  }, [hasTrip, runSync]);

  // A trip that was stopped but not fully uploaded finishes on the next visit.
  useEffect(() => {
    if (!finishing) return;
    const timer = window.setTimeout(() => void runSync(), 0);
    return () => window.clearTimeout(timer);
  }, [finishing, runSync]);

  // The browser releases the wake lock when the page is hidden; take it again when visible.
  useEffect(() => {
    if (!watching) return;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void requestWakeLock();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [requestWakeLock, watching]);

  useEffect(() => () => {
    if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
    void wakeLock.current?.release().catch(() => undefined);
  }, []);

  if (!settings || editingSettings) {
    return (
      <Shell>
        <SafetyNote />
        <SettingsForm
          initial={settings}
          locked={trip !== null}
          onSave={(saved) => {
            setSettings(saveSettings({ ...saved, deviceId: settings?.deviceId }));
            setEditingSettings(false);
          }}
          onCancel={settings ? () => setEditingSettings(false) : undefined}
        />
      </Shell>
    );
  }

  const recording = trip?.phase === 'recording' && watching;
  const interrupted = trip?.phase === 'recording' && !watching;
  const pointCount = trip ? trip.uploadedCount + trip.pending.length : 0;
  const accuracyColor = accuracy === null ? 'text-[#8f9bb8]'
    : accuracy <= 20 ? 'text-emerald-400' : accuracy <= TRIP_LIMITS.maxAccuracyM ? 'text-amber-300' : 'text-[#e5484d]';

  return (
    <Shell>
      <SafetyNote />

      {interrupted && (
        <section className="raasta-panel space-y-3 border-amber-400/40 p-4">
          <p className="text-sm font-semibold">Unfinished trip from {formatClock(trip.startedAt)}</p>
          <p className="text-xs text-[#8f9bb8]">
            {pointCount} points recorded, {trip.pending.length} not uploaded yet. Resume if you are still on this trip,
            otherwise stop it to upload the rest.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={startWatching} className="raasta-button-primary min-h-11 rounded-full text-sm font-semibold">
              Resume recording
            </button>
            <button type="button" onClick={stop} className="raasta-button-secondary min-h-11 rounded-full text-sm font-semibold">
              Stop &amp; upload
            </button>
          </div>
        </section>
      )}

      <section className="flex flex-col items-center gap-3 py-2">
        {!trip && (
          <button
            type="button"
            onClick={start}
            className="grid h-44 w-44 place-items-center rounded-full bg-[#7cc4ff] text-2xl font-bold text-[#0b1220] shadow-[0_0_40px_rgba(124,196,255,0.25)] active:scale-[0.98]"
          >
            Start
          </button>
        )}
        {recording && (
          <button
            type="button"
            onClick={stop}
            className="grid h-44 w-44 place-items-center rounded-full bg-[#e5484d] text-2xl font-bold text-white shadow-[0_0_40px_rgba(229,72,77,0.3)] active:scale-[0.98]"
          >
            Stop
          </button>
        )}
        {trip?.phase === 'finishing' && (
          <div className="raasta-panel w-full space-y-3 p-4 text-center">
            <p className="text-sm font-semibold">Finishing trip...</p>
            <p className="text-xs text-[#8f9bb8]">{trip.pending.length} points left to upload.</p>
            <button type="button" onClick={() => void runSync()} className="raasta-button-secondary min-h-11 w-full rounded-full text-sm font-semibold">
              Retry upload now
            </button>
          </div>
        )}
        <p className="text-xs text-[#8f9bb8]">
          {settings.recorderName} · {settings.vehicle === 'car' ? 'Car' : 'Bike'}
        </p>
      </section>

      {trip && (
        <section className="grid grid-cols-2 gap-2">
          <Stat label="Time" value={formatDuration((trip.endedAt ? Date.parse(trip.endedAt) : now) - Date.parse(trip.startedAt))} />
          <Stat label="Distance" value={`${(trip.distanceM / 1000).toFixed(2)} km`} />
          <Stat label="Points" value={`${pointCount}`} note={trip.pending.length ? `${trip.pending.length} waiting` : 'all uploaded'} />
          <Stat
            label="GPS accuracy"
            value={accuracy === null ? '--' : `${Math.round(accuracy)} m`}
            valueClass={accuracyColor}
            note={accuracy !== null && accuracy > TRIP_LIMITS.maxAccuracyM ? 'too weak, not recorded' : undefined}
          />
        </section>
      )}

      {recording && (
        <p className={`rounded-xl border px-3 py-2 text-xs ${wakeLockState === 'active' ? 'border-[#1f2a44] text-[#8f9bb8]' : 'border-amber-400/50 text-amber-200'}`}>
          {wakeLockState === 'active'
            ? 'Screen is kept on. Recording pauses if the screen turns off or you switch apps.'
            : wakeLockState === 'unsupported'
              ? 'This browser cannot keep the screen on. Set screen timeout to the maximum: recording pauses if the screen turns off.'
              : 'Screen lock is not held. Recording pauses if the screen turns off or you switch apps.'}
        </p>
      )}
      {trip && !trip.leftStart && trip.phase === 'recording' && (
        <p className="text-xs text-[#8f9bb8]">The first 150 m are not uploaded (privacy).</p>
      )}
      {gpsError && <p className="rounded-xl border border-[#e5484d]/50 px-3 py-2 text-xs text-[#ffb4b6]" role="alert">{gpsError}</p>}
      {status && (
        <p
          className={`rounded-xl border px-3 py-2 text-xs ${status.kind === 'ok' ? 'border-[#1f2a44] text-[#8f9bb8]' : 'border-amber-400/50 text-amber-200'}`}
          role="status"
        >
          Upload: {status.message}
        </p>
      )}

      {!trip && (
        <button type="button" onClick={() => setEditingSettings(true)} className="self-center text-xs text-[#8f9bb8] underline underline-offset-4">
          Change name, team token or vehicle
        </button>
      )}
    </Shell>
  );
}

function SafetyNote() {
  return (
    <p className="rounded-xl border border-amber-400/40 bg-amber-400/5 px-3 py-2 text-xs leading-5 text-amber-100">
      <span className="font-semibold">Safety: </span>{SAFETY_NOTE}
    </p>
  );
}

function Stat({ label, value, note, valueClass = '' }: { label: string; value: string; note?: string; valueClass?: string }) {
  return (
    <div className="raasta-panel px-3 py-2">
      <p className="raasta-section-label">{label}</p>
      <p className={`text-2xl font-semibold tabular-nums ${valueClass}`}>{value}</p>
      {note && <p className="text-[11px] text-[#8f9bb8]">{note}</p>}
    </div>
  );
}

function SettingsForm({
  initial,
  locked,
  onSave,
  onCancel,
}: {
  initial: RecorderSettings | null;
  locked: boolean;
  onSave: (settings: { recorderName: string; token: string; vehicle: Vehicle }) => void;
  onCancel?: () => void;
}) {
  const [recorderName, setRecorderName] = useState(initial?.recorderName ?? '');
  const [token, setToken] = useState(initial?.token ?? '');
  const [vehicle, setVehicle] = useState<Vehicle>(initial?.vehicle ?? 'car');
  const valid = recorderName.trim().length > 0 && recorderName.trim().length <= TRIP_LIMITS.maxNameLength && token.trim().length > 0;

  return (
    <form
      className="raasta-panel space-y-4 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) onSave({ recorderName: recorderName.trim(), token: token.trim(), vehicle });
      }}
    >
      <label className="block space-y-1">
        <span className="raasta-section-label">Your name</span>
        <input
          value={recorderName}
          onChange={(event) => setRecorderName(event.target.value)}
          maxLength={TRIP_LIMITS.maxNameLength}
          autoComplete="name"
          className="min-h-11 w-full rounded-xl border border-[#1f2a44] bg-[#0b1220] px-3 text-sm outline-none focus:border-[#7cc4ff]"
        />
      </label>
      <label className="block space-y-1">
        <span className="raasta-section-label">Team token</span>
        <input
          value={token}
          onChange={(event) => setToken(event.target.value)}
          type="password"
          autoComplete="off"
          className="min-h-11 w-full rounded-xl border border-[#1f2a44] bg-[#0b1220] px-3 text-sm outline-none focus:border-[#7cc4ff]"
        />
        <span className="block text-[11px] text-[#8f9bb8]">Ask the team lead. It is saved on this phone only.</span>
      </label>
      <fieldset className="space-y-1" disabled={locked}>
        <legend className="raasta-section-label">Vehicle</legend>
        <div className="grid grid-cols-2 gap-2">
          {(['car', 'bike'] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={vehicle === option}
              onClick={() => setVehicle(option)}
              className={`min-h-11 rounded-xl border text-sm font-medium ${
                vehicle === option ? 'border-[#7cc4ff] bg-[#7cc4ff]/10 text-[#7cc4ff]' : 'border-[#1f2a44] text-[#8f9bb8]'
              }`}
            >
              {option === 'car' ? 'Car' : 'Bike'}
            </button>
          ))}
        </div>
        {locked && <span className="block text-[11px] text-[#8f9bb8]">Vehicle can be changed after the current trip.</span>}
      </fieldset>
      <div className="flex gap-2">
        <button type="submit" disabled={!valid} className="raasta-button-primary min-h-11 flex-1 rounded-full text-sm font-semibold disabled:opacity-50">
          Save
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} className="raasta-button-secondary min-h-11 rounded-full px-4 text-sm">
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
