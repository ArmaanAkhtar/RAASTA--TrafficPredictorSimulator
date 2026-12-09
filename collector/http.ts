const SENSITIVE_QUERY_NAMES = /^(key|api_key|apikey|access_token|token)$/i;
const SENSITIVE_TEXT_PATTERN = /((?:key|api[_-]?key|apikey|access[_-]?token|authorization)\s*[=:]\s*["']?)[^&\s,"'}]+/gi;
const REQUEST_TIMEOUT_MS = 20_000;
const RETRY_DELAYS_MS = [1_000, 3_000, 7_000];
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export class FetchJsonError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'FetchJsonError';
  }
}

function requestBodySize(body: BodyInit | null | undefined): number {
  if (typeof body === 'string') return Buffer.byteLength(body);
  if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString());
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  return 0;
}

function requestMethod(init: RequestInit): string {
  return (init.method ?? 'GET').toUpperCase();
}

function requestUrlString(url: string | URL | Request): string {
  return url instanceof Request ? url.url : url.toString();
}

function sensitiveValues(url: string, init: RequestInit): string[] {
  const values: string[] = [];
  try {
    const parsedUrl = new URL(url);
    for (const [name, value] of parsedUrl.searchParams) {
      if (SENSITIVE_QUERY_NAMES.test(name) && value) values.push(value);
    }
  } catch {
    // URL validation will be surfaced by fetch itself with request context.
  }
  const headers = new Headers(init.headers);
  const apiKey = headers.get('apikey');
  if (apiKey) values.push(apiKey);
  const authorization = headers.get('authorization');
  const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) values.push(bearer);
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

function redactUrl(url: string, secrets: string[]): string {
  let redacted = url.replace(/([?&](?:key|api_key|apikey|access_token|token)=)[^&]*/gi, '$1***');
  for (const secret of secrets) redacted = redacted.split(secret).join('***');
  return redacted;
}

function redactText(text: string, secrets: string[]): string {
  let redacted = text.replace(SENSITIVE_TEXT_PATTERN, '$1***');
  for (const secret of secrets) redacted = redacted.split(secret).join('***');
  return redacted;
}

function errorCauseDetails(error: unknown, secrets: string[]): string {
  const outerMessage = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error.cause : undefined;
  const causeRecord = typeof cause === 'object' && cause !== null
    ? cause as Record<string, unknown>
    : {};
  const field = (name: string): string => {
    const value = causeRecord[name];
    if (typeof value !== 'string' && typeof value !== 'number') return '(none)';
    return redactText(String(value), secrets);
  };
  return redactText(outerMessage, secrets) +
    `; cause name=${field('name')}, code=${field('code')}, message=${field('message')}, ` +
    `errno=${field('errno')}, syscall=${field('syscall')}, hostname=${field('hostname')}`;
}

function requestSignal(signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function retryDelay(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function errorMessage(
  label: string,
  status: number | string,
  statusText: string,
  contentType: string,
  url: string,
  method: string,
  bodySize: number,
  responseBody: string,
): string {
  return [
    `${label} request failed`,
    `HTTP status: ${status}`,
    `status text: ${statusText || '(none)'}`,
    `content-type: ${contentType || '(none)'}`,
    `URL: ${url}`,
    `method: ${method}`,
    `request body size: ${bodySize} bytes`,
    `response body (first 400 chars): ${responseBody.slice(0, 400) || '(empty)'}`,
  ].join('; ');
}

/** Fetch and parse JSON without exposing query/API keys in diagnostic errors. */
export async function fetchJson(
  label: 'tomtom' | 'supabase' | 'open-meteo',
  url: string | URL | Request,
  init: RequestInit = {},
  options: { onRetry?: () => boolean } = {},
): Promise<unknown> {
  const rawUrl = requestUrlString(url);
  const method = requestMethod(init);
  const bodySize = requestBodySize(init.body);
  const secrets = sensitiveValues(rawUrl, init);
  const safeUrl = redactUrl(rawUrl, secrets);
  const suppliedSignal = init.signal ?? (url instanceof Request ? url.signal : undefined);
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        signal: requestSignal(suppliedSignal),
      });
    } catch (error) {
      const requestError = new FetchJsonError(errorMessage(
        label,
        'unavailable',
        errorCauseDetails(error, secrets),
        '(unavailable)',
        safeUrl,
        method,
        bodySize,
        '(no response body)',
      ), null);
      if (attempt >= RETRY_DELAYS_MS.length) throw requestError;
      if (options.onRetry && !options.onRetry()) throw requestError;
      console.warn(`${label} retry ${attempt + 1}/${RETRY_DELAYS_MS.length} after network failure.`);
      await retryDelay(RETRY_DELAYS_MS[attempt]!);
      continue;
    }

    let responseBody: string;
    try {
      responseBody = await response.text();
    } catch (error) {
      const requestError = new FetchJsonError(errorMessage(
        label,
        'unavailable',
        errorCauseDetails(error, secrets),
        '(unavailable)',
        safeUrl,
        method,
        bodySize,
        '(response body could not be read)',
      ), null);
      if (attempt >= RETRY_DELAYS_MS.length) throw requestError;
      if (options.onRetry && !options.onRetry()) throw requestError;
      console.warn(`${label} retry ${attempt + 1}/${RETRY_DELAYS_MS.length} after network failure.`);
      await retryDelay(RETRY_DELAYS_MS[attempt]!);
      continue;
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok) {
      const requestError = new FetchJsonError(errorMessage(
        label,
        response.status,
        redactText(response.statusText, secrets),
        contentType,
        safeUrl,
        method,
        bodySize,
        redactText(responseBody, secrets),
      ), response.status);
      if (!RETRYABLE_STATUSES.has(response.status) || attempt >= RETRY_DELAYS_MS.length) {
        throw requestError;
      }
      if (options.onRetry && !options.onRetry()) throw requestError;
      console.warn(`${label} retry ${attempt + 1}/${RETRY_DELAYS_MS.length} after HTTP ${response.status}.`);
      await retryDelay(RETRY_DELAYS_MS[attempt]!);
      continue;
    }
    if (!responseBody.trim()) return undefined;

    try {
      return JSON.parse(responseBody) as unknown;
    } catch {
      throw new FetchJsonError(errorMessage(
        label,
        response.status,
        redactText(response.statusText, secrets),
        contentType,
        safeUrl,
        method,
        bodySize,
        redactText(responseBody, secrets),
      ), response.status);
    }
  }
}
