import { fetchJson } from '../collector/http';
import { fetchTomTomRoute } from '../collector/providers/tomtom';
import {
  executeRouteJob,
  RouteRequestError,
  type FallbackState,
  type RequestMode,
  type RouteLeg,
  type RouteResult,
} from '../collector/legs';
import type { Segment } from '../src/lib/types';

let failures = 0;
function report(name: string, passed: boolean): void {
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
  if (!passed) failures += 1;
}

const originalFetch = globalThis.fetch;
async function run(): Promise<void> {
  try {
    globalThis.fetch = async () => new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const parsed = await fetchJson('supabase', 'https://example.test/rest/v1/rows', { method: 'GET' });
    report('Valid JSON response parses through fetchJson', typeof parsed === 'object' && parsed !== null && 'ok' in parsed);

    const secret = 'never-print-this-key';
    let badRequestCalls = 0;
    globalThis.fetch = async () => {
      badRequestCalls += 1;
      return new Response(`<!DOCTYPE html> key=${secret} ${secret}`, {
        status: 400,
        statusText: 'Bad Request',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    };
    let diagnostic = '';
    try {
      await fetchJson('tomtom', `https://example.test/route?key=${secret}`, {
        method: 'POST',
        body: '{"sample":true}',
      });
    } catch (error) {
      diagnostic = error instanceof Error ? error.message : String(error);
    }
    report(
      'HTTP error diagnostic includes request context and redacts keys',
      diagnostic.includes('tomtom') && diagnostic.includes('HTTP status: 400') &&
        diagnostic.includes('Bad Request') && diagnostic.includes('text/html') &&
        diagnostic.includes('https://example.test/route?key=***') &&
        diagnostic.includes('method: POST') && diagnostic.includes('request body size: 15 bytes') &&
        diagnostic.includes('first 400 chars') && !diagnostic.includes(secret) && badRequestCalls === 1,
    );
    report('HTTP 400 is not retried', badRequestCalls === 1);

    const serviceKey = 'supabase-service-key-never-print';
    globalThis.fetch = async () => new Response(`{"error":"${serviceKey}"}`, {
      status: 401,
      statusText: 'Unauthorized',
      headers: { 'content-type': 'application/json' },
    });
    let supabaseDiagnostic = '';
    try {
      await fetchJson('supabase', 'https://example.test/rest/v1/rows', {
        method: 'POST',
        headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
        body: '{}',
      });
    } catch (error) {
      supabaseDiagnostic = error instanceof Error ? error.message : String(error);
    }
    report(
      'Supabase error diagnostic redacts service keys from headers and body',
      supabaseDiagnostic.includes('supabase') &&
        supabaseDiagnostic.includes('HTTP status: 401') &&
        !supabaseDiagnostic.includes(serviceKey),
    );

    globalThis.fetch = async () => new Response('<html>bad</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
    let invalidJsonDiagnostic = '';
    try {
      await fetchJson('open-meteo', 'https://example.test/weather');
    } catch (error) {
      invalidJsonDiagnostic = error instanceof Error ? error.message : String(error);
    }
    report(
      'Non-JSON 2xx response reports status, content type, and body preview',
      invalidJsonDiagnostic.includes('open-meteo') &&
        invalidJsonDiagnostic.includes('HTTP status: 200') &&
        invalidJsonDiagnostic.includes('text/html') &&
        invalidJsonDiagnostic.includes('<html>bad</html>'),
    );

    globalThis.fetch = async () => new Response(null, { status: 204 });
    const empty = await fetchJson('supabase', 'https://example.test/rest/v1/rows', { method: 'POST' });
    report('Empty successful Supabase response is accepted', empty === undefined);

    const networkSecret = 'cause-secret-never-print';
    const networkFailure = Object.assign(new TypeError('fetch failed'), {
      cause: {
        name: 'Error',
        code: 'ECONNRESET',
        message: `connect failed key=${networkSecret}`,
        errno: -4077,
        syscall: 'connect',
        hostname: 'database.example.test',
      },
    });
    let causeDiagnostic = '';
    globalThis.fetch = async () => {
      throw networkFailure;
    };
    try {
      await fetchJson('supabase', `https://example.test/rows?key=${networkSecret}`, {}, { onRetry: () => false });
    } catch (error) {
      causeDiagnostic = error instanceof Error ? error.message : String(error);
    }
    report(
      'Network failure diagnostic includes redacted cause details',
      causeDiagnostic.includes('fetch failed') &&
        causeDiagnostic.includes('cause name=Error') &&
        causeDiagnostic.includes('code=ECONNRESET') &&
        causeDiagnostic.includes('errno=-4077') &&
        causeDiagnostic.includes('syscall=connect') &&
        causeDiagnostic.includes('hostname=database.example.test') &&
        causeDiagnostic.includes('URL: https://example.test/rows?key=***') &&
        !causeDiagnostic.includes(networkSecret),
    );

    let retryCalls = 0;
    const requestTimeouts: boolean[] = [];
    const retryLogs: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => retryLogs.push(String(message));
    globalThis.fetch = async (_input, init) => {
      retryCalls += 1;
      requestTimeouts.push(init?.signal instanceof AbortSignal);
      if (retryCalls === 1) return new Response('temporary', { status: 503 });
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    try {
      const retried = await fetchJson('open-meteo', 'https://example.test/weather');
      report(
        'Retryable HTTP failures retry with per-attempt timeout',
        retryCalls === 2 && retryLogs.some((message) => message.includes('open-meteo retry 1/3')) &&
          requestTimeouts.every(Boolean) &&
          typeof retried === 'object' && retried !== null && 'ok' in retried,
      );
    } finally {
      console.warn = originalWarn;
    }

    let networkRetryCalls = 0;
    const networkRetryLogs: string[] = [];
    console.warn = (message?: unknown) => networkRetryLogs.push(String(message));
    globalThis.fetch = async () => {
      networkRetryCalls += 1;
      if (networkRetryCalls === 1) throw new TypeError('fetch failed');
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    try {
      const retried = await fetchJson('supabase', 'https://example.test/rows');
      report(
        'Network-level failures are retried',
        networkRetryCalls === 2 && networkRetryLogs.some((message) => message.includes('supabase retry 1/3')) &&
          typeof retried === 'object' && retried !== null && 'ok' in retried,
      );
    } finally {
      console.warn = originalWarn;
    }

    const point = (latitude: number, longitude: number) => ({ latitude, longitude });
    const segment = (id: string, lengthM: number) => ({ id, roadName: 'Test Road', lengthM }) as Segment;
    const testLegs: RouteLeg[] = [
      {
        segment: segment('seg-1', 500), label: 'seg-1', from: point(24.86, 67), to: point(24.86, 67.005),
        expectedLengthM: 500, supportingPoints: [point(24.86, 67), point(24.86, 67.0025), point(24.86, 67.005)],
      },
      {
        segment: null, label: 'short', from: point(24.86, 67.005), to: point(24.86, 67.006),
        expectedLengthM: 100, supportingPoints: [point(24.86, 67.005), point(24.86, 67.006)],
      },
      {
        segment: segment('seg-2', 600), label: 'seg-2', from: point(24.86, 67.006), to: point(24.86, 67.012),
        expectedLengthM: 600, supportingPoints: [point(24.86, 67.006), point(24.86, 67.009), point(24.86, 67.012)],
      },
    ];
    const legResponse = (count: number) => JSON.stringify({
      routes: [{
        summary: { lengthInMeters: 1200, travelTimeInSeconds: 120, noTrafficTravelTimeInSeconds: 90 },
        legs: Array.from({ length: count }, () => ({
          summary: {
            lengthInMeters: 400, travelTimeInSeconds: 40, noTrafficTravelTimeInSeconds: 30,
            trafficDelayInSeconds: 10, apiKey: 'test-key-not-logged',
          },
        })),
      }],
    });

    let tomtomUrl: URL | null = null;
    let tomtomBody: unknown;
    let tomtomResponseLog = '';
    const originalLog = console.log;
    console.log = (message?: unknown) => {
      tomtomResponseLog += `${String(message)}\n`;
    };
    globalThis.fetch = async (input, init) => {
      tomtomUrl = new URL(input instanceof Request ? input.url : input.toString());
      tomtomBody = JSON.parse(String(init?.body)) as unknown;
      return new Response(legResponse(3), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    let perLegResult: RouteResult | null = null;
    try {
      perLegResult = await fetchTomTomRoute(testLegs, 'per-leg', 'test-key-not-logged', () => true, { verbose: true });
    } finally {
      console.log = originalLog;
    }
    const requestedUrl = tomtomUrl as URL | null;
    const body = tomtomBody as { legs?: Array<{ supportingPoints?: Array<{ latitude: number; longitude: number }> }> };
    const pathLocations = decodeURIComponent(requestedUrl?.pathname.split('/')[4] ?? '').split(':');
    report(
      'Per-leg request puts every segment boundary in the URL and keeps the required parameters',
      JSON.stringify(pathLocations) === JSON.stringify(['24.86,67', '24.86,67.005', '24.86,67.006', '24.86,67.012']) &&
        requestedUrl?.searchParams.get('traffic') === 'true' &&
        requestedUrl.searchParams.get('computeTravelTimeFor') === 'all' &&
        requestedUrl.searchParams.get('routeType') === 'fastest' &&
        requestedUrl.searchParams.get('travelMode') === 'car' &&
        requestedUrl.searchParams.get('minDeviationDistance') === '0' &&
        !requestedUrl.searchParams.has('extendedRouteRepresentation'),
    );
    report(
      'Per-leg body has one legs[] entry per leg with that leg\'s own supporting points and no top-level supportingPoints',
      JSON.stringify(Object.keys(body ?? {})) === '["legs"]' &&
        body.legs?.length === 3 &&
        body.legs.every((leg, index) => JSON.stringify(leg) === JSON.stringify({ supportingPoints: testLegs[index]!.supportingPoints })),
    );
    report(
      'Per-leg response returns one summary per leg',
      perLegResult?.legs.length === 3 && perLegResult.legs[0]?.trafficDelaySeconds === 10 &&
        perLegResult.legs[0].noTrafficTravelTimeSeconds === 30,
    );
    report(
      'Verbose TomTom output includes leg structure and redacts keys',
      tomtomResponseLog.includes('routeKeys=') && tomtomResponseLog.includes('legs=3') &&
        tomtomResponseLog.includes('firstLegSummaries=') && !tomtomResponseLog.includes('test-key-not-logged'),
    );

    globalThis.fetch = async (input, init) => {
      tomtomUrl = new URL(input instanceof Request ? input.url : input.toString());
      tomtomBody = JSON.parse(String(init?.body)) as unknown;
      return new Response(legResponse(1), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await fetchTomTomRoute([testLegs[2]!], 'per-segment', 'test-key-not-logged', () => true);
    const segmentUrl = tomtomUrl as URL | null;
    report(
      'Per-segment request routes one segment with top-level supportingPoints',
      decodeURIComponent(segmentUrl?.pathname.split('/')[4] ?? '') === '24.86,67.006:24.86,67.012' &&
        JSON.stringify(tomtomBody) === JSON.stringify({ supportingPoints: testLegs[2]!.supportingPoints }),
    );

    globalThis.fetch = async () => new Response(legResponse(1), { status: 200, headers: { 'content-type': 'application/json' } });
    let legCountError = '';
    try {
      await fetchTomTomRoute(testLegs, 'per-leg', 'test-key-not-logged', () => true);
    } catch (error) {
      legCountError = error instanceof Error ? error.message : '';
    }
    report('A TomTom leg count different from the requested legs fails the request', legCountError.includes('1 leg(s) for 3 requested leg(s)'));

    globalThis.fetch = async () => new Response('{"detailedError":{"code":"BAD_INPUT"}}', { status: 400, statusText: 'Bad Request' });
    let rejectedStatus: number | null = null;
    try {
      await fetchTomTomRoute(testLegs, 'per-leg', 'test-key-not-logged', () => true);
    } catch (error) {
      rejectedStatus = error instanceof RouteRequestError ? error.status : null;
    }
    report('A TomTom HTTP 400 surfaces its status for the fallback', rejectedStatus === 400);

    const calls: Array<{ mode: RequestMode; labels: string }> = [];
    const fallbackFetch = async (legs: RouteLeg[], mode: RequestMode): Promise<RouteResult> => {
      calls.push({ mode, labels: legs.map((leg) => leg.label).join(',') });
      if (mode === 'per-leg') throw new RouteRequestError('HTTP status: 400', 400);
      return { legs: legs.map(() => ({ travelTimeSeconds: 50, noTrafficTravelTimeSeconds: 40, trafficDelaySeconds: 10, lengthMeters: 500 })), attempts: 1, observedAt: 'now' };
    };
    const state: FallbackState = { perLegRejected: null };
    const job = { chainIndex: 0, label: 'chain 1', mode: 'per-leg' as const, legs: testLegs };
    const firstOutcome = await executeRouteJob(job, fallbackFetch, state);
    const secondOutcome = await executeRouteJob({ ...job, label: 'chain 2' }, fallbackFetch, state);
    report(
      'HTTP 400 on a per-leg request falls back to one request per observable segment',
      JSON.stringify(calls.slice(0, 3)) === JSON.stringify([
        { mode: 'per-leg', labels: 'seg-1,short,seg-2' },
        { mode: 'per-segment', labels: 'seg-1' },
        { mode: 'per-segment', labels: 'seg-2' },
      ]) && firstOutcome.results.length === 2 && firstOutcome.errors.length === 0 &&
        firstOutcome.perLegRejection === 'HTTP status: 400' && state.perLegRejected !== null,
    );
    report(
      'After a per-leg rejection, later jobs go straight to per-segment requests',
      calls.length === 5 && calls.slice(3).every((call) => call.mode === 'per-segment') &&
        secondOutcome.results.length === 2 && secondOutcome.perLegRejection === undefined,
    );

    const otherFailureCalls: RequestMode[] = [];
    const otherFailure = await executeRouteJob(job, async (_legs, mode) => {
      otherFailureCalls.push(mode);
      throw new RouteRequestError('HTTP status: 403', 403);
    }, { perLegRejected: null });
    report(
      'Non-400 per-leg failures are reported without falling back',
      JSON.stringify(otherFailureCalls) === '["per-leg"]' && otherFailure.errors.length === 1 &&
        otherFailure.errors[0]?.startsWith('chain 1: ') === true,
    );

    const budgetOutcome = await executeRouteJob({ ...job, mode: 'per-segment' }, async () => {
      throw new RouteRequestError('TomTom request budget exhausted.', null, true);
    }, { perLegRejected: null });
    report(
      'Segments skipped for lack of request budget are not counted as failures',
      budgetOutcome.errors.length === 0 && JSON.stringify(budgetOutcome.budgetSkipped) === '["seg-1","seg-2"]',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log(`${failures === 0 ? 'All collector HTTP checks passed.' : `${failures} collector HTTP check(s) failed.`}`);
  if (failures > 0) process.exitCode = 1;
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Collector HTTP test failed.');
  process.exitCode = 1;
});
