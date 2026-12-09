const SENSITIVE_QUERY_NAMES = /^(key|api_key|apikey|access_token|token)$/i;
const SENSITIVE_TEXT_PATTERN = /((?:key|api[_-]?key|apikey|access[_-]?token|authorization)\s*[=:]\s*["']?)[^&\s,"'}]+/gi;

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
export async function fetchJson(label: 'tomtom' | 'supabase' | 'open-meteo', url: string | URL | Request, init: RequestInit = {}): Promise<unknown> {
  const rawUrl = requestUrlString(url);
  const method = requestMethod(init);
  const bodySize = requestBodySize(init.body);
  const secrets = sensitiveValues(rawUrl, init);
  const safeUrl = redactUrl(rawUrl, secrets);
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'network error';
    throw new FetchJsonError(errorMessage(
      label,
      'unavailable',
      redactText(detail, secrets),
      '(unavailable)',
      safeUrl,
      method,
      bodySize,
      '(no response body)',
    ), null);
  }

  const responseBody = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok) {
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
