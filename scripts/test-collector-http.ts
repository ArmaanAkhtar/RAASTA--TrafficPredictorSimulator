import { fetchJson } from '../collector/http';
import { fetchTomTomRoute } from '../collector/providers/tomtom';
import type { RouteLegGroup } from '../collector/chains';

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
      return new Response(JSON.stringify({
        routes: [{
          summary: { lengthInMeters: 100, travelTimeInSeconds: 20, noTrafficTravelTimeInSeconds: 15 },
          legs: [{
            points: [
              { latitude: 24.86, longitude: 67 },
              { latitude: 24.861, longitude: 67.001 },
            ],
          }],
          progress: [{ pointIndex: 1, travelTimeInSeconds: 20, apiKey: 'test-key-not-logged' }],
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const group: RouteLegGroup = {
      segments: [],
      recordSegment: null,
      fromLatLon: [24.86, 67],
      toLatLon: [24.861, 67.001],
      lengthM: 100,
      geometry: [],
    };
    try {
      await fetchTomTomRoute([group], [
        { latitude: 24.86, longitude: 67 },
        { latitude: 24.861, longitude: 67.001 },
      ], 'test-key-not-logged', () => true, false, true);
    } finally {
      console.log = originalLog;
    }
    const bodyKeys = typeof tomtomBody === 'object' && tomtomBody !== null
      ? Object.keys(tomtomBody)
      : [];
    report(
      'TomTom request keeps minDeviationDistance in URL and sends only supportingPoints in JSON body',
      tomtomUrl?.searchParams.get('minDeviationDistance') === '0' &&
        JSON.stringify(bodyKeys) === '["supportingPoints"]',
    );
    report(
      'Verbose TomTom output includes route structure and redacts keys',
      tomtomResponseLog.includes('routeKeys=') &&
        tomtomResponseLog.includes('progressEntries=1') &&
        tomtomResponseLog.includes('routePoints=2') &&
        tomtomResponseLog.includes('firstProgressEntries=') &&
        !tomtomResponseLog.includes('test-key-not-logged'),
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
