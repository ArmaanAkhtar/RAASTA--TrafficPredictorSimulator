import * as fs from 'fs';
import * as path from 'path';

const ROADS_FILE = path.join(process.cwd(), 'public', 'data', 'roads.geojson');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function duplicateKey(name: string): string {
  return name.toLowerCase().replace(/[\s.-]/g, '');
}

function trailingSuffix(name: string): string | null {
  return name.trim().match(/\b(road|rd|street|st)$/i)?.[1].toLowerCase() ?? null;
}

function possibleDuplicateKey(name: string): string {
  const withoutSuffix = name.trim().replace(/[.-]/g, ' ').replace(/\s+\b(road|rd|street|st)$/i, '');
  return duplicateKey(withoutSuffix);
}

function main(): void {
  if (!fs.existsSync(ROADS_FILE)) {
    console.error('public/data/roads.geojson not found.');
    process.exitCode = 1;
    return;
  }

  const data: unknown = JSON.parse(fs.readFileSync(ROADS_FILE, 'utf8'));
  if (!isRecord(data) || !Array.isArray(data.features)) {
    console.error('roads.geojson is not a GeoJSON FeatureCollection.');
    process.exitCode = 1;
    return;
  }

  const namesByKey = new Map<string, Set<string>>();
  const namesByPossibleKey = new Map<string, Set<string>>();
  for (const feature of data.features) {
    if (!isRecord(feature) || !isRecord(feature.properties)) continue;
    const name = feature.properties.name;
    if (typeof name !== 'string' || name.trim() === '') continue;
    const key = duplicateKey(name);
    const names = namesByKey.get(key) ?? new Set<string>();
    names.add(name);
    namesByKey.set(key, names);

    const possibleKey = possibleDuplicateKey(name);
    const possibleNames = namesByPossibleKey.get(possibleKey) ?? new Set<string>();
    possibleNames.add(name);
    namesByPossibleKey.set(possibleKey, possibleNames);
  }

  const duplicates = [...namesByKey.entries()]
    .filter(([, names]) => names.size > 1)
    .sort(([a], [b]) => a.localeCompare(b));

  if (duplicates.length > 0) {
    console.log('Near-duplicate road names (case-insensitive; spaces, dots and hyphens ignored):');
    for (const [key, names] of duplicates) {
      console.log(`  ${key}: ${[...names].sort((a, b) => a.localeCompare(b)).join(' | ')}`);
    }
  } else {
    console.log('No near-duplicate road names found.');
  }

  const possibleDuplicates = [...namesByPossibleKey.entries()]
    .filter(([, names]) => names.size > 1 && new Set([...names].map(trailingSuffix)).size > 1)
    .sort(([a], [b]) => a.localeCompare(b));
  if (possibleDuplicates.length > 0) {
    console.log('\npossible duplicates (check manually):');
    for (const [key, names] of possibleDuplicates) {
      console.log(`  ${key}: ${[...names].sort((a, b) => a.localeCompare(b)).join(' | ')}`);
    }
  }
}

main();
