import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Segment } from '../src/lib/types';

const SEGMENTS_PATH = path.join(process.cwd(), 'public', 'data', 'segments.json');
const BATCH_SIZE = 500;

interface SegmentRow {
  id: string;
  road_id: string;
  road_name: string;
  dir: string;
  type: string;
  length_m: number;
  from_lat: number;
  from_lon: number;
  to_lat: number;
  to_lon: number;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

async function seed(): Promise<void> {
  const segments: unknown = JSON.parse(fs.readFileSync(SEGMENTS_PATH, 'utf8'));
  if (!Array.isArray(segments)) throw new Error('public/data/segments.json must contain an array.');
  const rows = (segments as Segment[]).map((segment): SegmentRow => ({
    id: segment.id,
    road_id: segment.roadId,
    road_name: segment.roadName,
    dir: segment.dir,
    type: segment.type,
    length_m: segment.lengthM,
    from_lat: segment.fromLatLon[0],
    from_lon: segment.fromLatLon[1],
    to_lat: segment.toLatLon[0],
    to_lon: segment.toLatLon[1],
  }));
  const baseUrl = requiredEnv('SUPABASE_URL').replace(/\/+$/, '');
  const serviceKey = requiredEnv('SUPABASE_SERVICE_KEY');

  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    let response: Response;
    try {
      response = await fetch(new URL('/rest/v1/segments?on_conflict=id', baseUrl), {
        method: 'POST',
        headers: {
          apikey: serviceKey,
          authorization: `Bearer ${serviceKey}`,
          'content-type': 'application/json',
          prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify(rows.slice(start, start + BATCH_SIZE)),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error('Supabase segment seed request failed due to a network error or timeout.');
    }
    if (!response.ok) throw new Error(`Supabase segment seed returned HTTP ${response.status}.`);
    console.log(`Seeded segments: ${Math.min(start + BATCH_SIZE, rows.length)}/${rows.length}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  seed().catch((error: unknown) => {
    console.error(`segment seed failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
  });
}
