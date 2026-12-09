import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const PAGE_SIZE = 1000;
const EXPORT_DIR = path.join(process.cwd(), 'data');

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = value instanceof Object ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function exportTable(baseUrl: string, key: string, table: string, columns: string[]): Promise<string> {
  const rows: unknown[][] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const url = new URL(`/rest/v1/${table}`, baseUrl);
    url.searchParams.set('select', columns.join(','));
    url.searchParams.set('order', table === 'observations' ? 'id.asc' : 'observed_at.asc');
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          apikey: key,
          authorization: `Bearer ${key}`,
          'range-unit': 'items',
          range: `${offset}-${offset + PAGE_SIZE - 1}`,
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error(`Supabase ${table} export failed due to a network error or timeout.`);
    }
    if (!response.ok) throw new Error(`Supabase ${table} export returned HTTP ${response.status}.`);
    const page: unknown = await response.json();
    if (!Array.isArray(page)) throw new Error(`Supabase ${table} export returned an invalid page.`);
    rows.push(...page.map((row) => {
      if (typeof row !== 'object' || row === null) throw new Error(`Supabase ${table} export returned an invalid row.`);
      const record = row as Record<string, unknown>;
      return columns.map((column) => record[column]);
    }));
    if (page.length < PAGE_SIZE) break;
  }
  return [columns.join(','), ...rows.map((row) => row.map(csvCell).join(','))].join('\r\n') + '\r\n';
}

async function runExport(): Promise<void> {
  const baseUrl = requiredEnv('SUPABASE_URL').replace(/\/+$/, '');
  const key = requiredEnv('SUPABASE_SERVICE_KEY');
  const observations = await exportTable(baseUrl, key, 'observations', [
    'id', 'segment_id', 'observed_at', 'run_id', 'travel_s', 'no_traffic_s', 'traffic_delay_s', 'leg_length_m', 'length_ok',
  ]);
  const weather = await exportTable(baseUrl, key, 'weather', ['observed_at', 'temp_c', 'precip_mm', 'rain_mm']);
  fs.mkdirSync(EXPORT_DIR, { recursive: true });
  fs.writeFileSync(path.join(EXPORT_DIR, 'observations.csv'), observations);
  fs.writeFileSync(path.join(EXPORT_DIR, 'weather.csv'), weather);
  console.log(`Exported ${observations.split('\r\n').length - 2} observation row(s) and ${weather.split('\r\n').length - 2} weather row(s) to data/.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runExport().catch((error: unknown) => {
    console.error(`collector export failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  });
}
