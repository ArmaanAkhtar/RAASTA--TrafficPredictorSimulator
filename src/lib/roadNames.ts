import roadAliases from '../../scripts/data/road_aliases.json';

function roadNameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const ROAD_ALIASES = new Map<string, string>(
  Object.entries(roadAliases).map(([alias, canonicalName]) => [roadNameKey(alias), canonicalName]),
);

export function canonicalRoadName(name: string): string {
  return ROAD_ALIASES.get(roadNameKey(name)) ?? name;
}
