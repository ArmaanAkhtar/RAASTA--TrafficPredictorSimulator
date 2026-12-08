/**
 * Build stable directed segments from the existing display roads and road graph.
 * Run: npx tsx scripts/build-segments.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseRoadGraphBinary } from '../src/lib/roadGraph';
import { MAP_PROJECTION_ORIGIN } from '../src/lib/projection';
import type { Pt, RoadType, Segment } from '../src/lib/types';

const ROOT = process.cwd();
const GRAPH_PATH = path.join(ROOT, 'public', 'data', 'road_graph.bin');
const ROADS_PATH = path.join(ROOT, 'public', 'data', 'roads.geojson');
const OUT_PATH = path.join(ROOT, 'public', 'data', 'segments.json');
const MIN_LENGTH_M = 400;
const MAX_LENGTH_M = 2500;
const MAIN_TYPES = new Set<RoadType>(['highway', 'arterial']);

interface RoadRecord {
  id: string;
  name: string;
  type: RoadType;
  lengthM: number;
}

interface RoadGraphLike {
  nodes: Pt[];
  dedges: Array<{
    id: number;
    from: number;
    to: number;
    len: number;
    roadId: string | null;
    type: RoadType;
    twoWay: boolean;
    edge: number;
    main: boolean;
  }>;
}

interface EdgeChainPiece {
  edges: RoadGraphLike['dedges'];
  dir: 'A' | 'B';
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readRoads(data: unknown): RoadRecord[] {
  if (!isRecord(data) || !Array.isArray(data.features)) throw new Error('roads.geojson is not a FeatureCollection.');
  const roads: RoadRecord[] = [];
  for (const feature of data.features) {
    if (!isRecord(feature) || !isRecord(feature.properties)) continue;
    const { id, name, type, lengthM } = feature.properties;
    if (
      typeof id === 'string' &&
      typeof name === 'string' &&
      (type === 'highway' || type === 'arterial') &&
      typeof lengthM === 'number' &&
      Number.isFinite(lengthM)
    ) {
      roads.push({ id, name, type, lengthM });
    }
  }
  return roads;
}

function roundedCoordinate(value: number): number {
  return Math.round(value / 10) * 10;
}

function shortHash(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(36).padStart(7, '0')}${(second >>> 0).toString(36).padStart(7, '0')}`;
}

function bearing(from: Pt, to: Pt): number {
  const degrees = (Math.atan2(to[0] - from[0], to[1] - from[1]) * 180) / Math.PI;
  return (degrees + 360) % 360;
}

// A is the direction whose overall heading is closer to north or east; B is its opposite.
function directionFor(edges: RoadGraphLike['dedges'], nodes: Pt[]): 'A' | 'B' {
  const first = edges[0];
  const last = edges[edges.length - 1];
  if (!first || !last) throw new Error('Cannot determine direction of an empty edge chain.');
  const heading = bearing(nodes[first.from], nodes[last.to]);
  return heading < 135 || heading >= 315 ? 'A' : 'B';
}

function localToLatLon([x, y]: Pt): [number, number] {
  const lat = MAP_PROJECTION_ORIGIN.lat0 + y / 110540;
  const metresPerDegreeLon = 111320 * Math.cos((MAP_PROJECTION_ORIGIN.lat0 * Math.PI) / 180);
  const lon = MAP_PROJECTION_ORIGIN.lon0 + x / metresPerDegreeLon;
  return [Number(lat.toFixed(6)), Number(lon.toFixed(6))];
}

function makeSegment(
  road: RoadRecord,
  dir: 'A' | 'B',
  edges: RoadGraphLike['dedges'],
  nodes: Pt[],
): Segment {
  const first = edges[0];
  const last = edges[edges.length - 1];
  if (!first || !last) throw new Error(`Cannot create an empty segment for ${road.id}.`);
  const from = nodes[first.from];
  const to = nodes[last.to];
  if (!from || !to) throw new Error(`Graph edge for ${road.id} references a missing node.`);
  const key = `${roundedCoordinate(from[0])},${roundedCoordinate(from[1])}>${roundedCoordinate(to[0])},${roundedCoordinate(to[1])}`;
  return {
    id: `${road.id}-${dir}-${shortHash(key)}`,
    roadId: road.id,
    roadName: road.name,
    dir,
    type: road.type,
    lengthM: Number(edges.reduce((sum, edge) => sum + edge.len, 0).toFixed(1)),
    from: [from[0], from[1]],
    to: [to[0], to[1]],
    fromLatLon: localToLatLon(from),
    toLatLon: localToLatLon(to),
    heading: Number(bearing(from, to).toFixed(1)),
    edgeIds: edges.map((edge) => edge.id),
  };
}

function mergeAdjacentShortSegments(
  input: Segment[],
  graph: RoadGraphLike,
  roadById: Map<string, RoadRecord>,
): Segment[] {
  const segments = [...input];
  const blockedPairs = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const short of segments) {
      const road = roadById.get(short.roadId);
      if (!road || road.lengthM < MIN_LENGTH_M || short.lengthM >= MIN_LENGTH_M) continue;
      const shortEdges = short.edgeIds.map((edgeId) => graph.dedges[edgeId]).filter(
        (edge): edge is RoadGraphLike['dedges'][number] => edge !== undefined,
      );
      const first = shortEdges[0];
      const last = shortEdges[shortEdges.length - 1];
      if (!first || !last) continue;

      const neighbor = segments.find((other) => {
        if (other === short || other.roadId !== short.roadId || other.dir !== short.dir) return false;
        const pairKey = [short.id, other.id].sort().join('|');
        if (blockedPairs.has(pairKey)) return false;
        const otherEdges = other.edgeIds.map((edgeId) => graph.dedges[edgeId]).filter(
          (edge): edge is RoadGraphLike['dedges'][number] => edge !== undefined,
        );
        const otherFirst = otherEdges[0];
        const otherLast = otherEdges[otherEdges.length - 1];
        return !!otherFirst && !!otherLast && (otherLast.to === first.from || last.to === otherFirst.from);
      });
      if (!neighbor) continue;

      const neighborEdges = neighbor.edgeIds.map((edgeId) => graph.dedges[edgeId]).filter(
        (edge): edge is RoadGraphLike['dedges'][number] => edge !== undefined,
      );
      const neighborFirst = neighborEdges[0];
      const neighborLast = neighborEdges[neighborEdges.length - 1];
      if (!neighborFirst || !neighborLast) continue;
      const joined = neighborLast.to === first.from
        ? [...neighborEdges, ...shortEdges]
        : [...shortEdges, ...neighborEdges];
      const merged = mergeAndSplitPieces([joined], road.lengthM)
        .map((chunk) => makeSegment(road, short.dir, chunk, graph.nodes));
      if (merged.some((segment) => segment.lengthM < MIN_LENGTH_M)) {
        blockedPairs.add([short.id, neighbor.id].sort().join('|'));
        continue;
      }
      const shortIndex = segments.indexOf(short);
      const neighborIndex = segments.indexOf(neighbor);
      segments.splice(Math.max(shortIndex, neighborIndex), 1);
      segments.splice(Math.min(shortIndex, neighborIndex), 1, ...merged);
      changed = true;
      break;
    }
  }
  return segments;
}

function stableEdgeOrder(a: RoadGraphLike['dedges'][number], b: RoadGraphLike['dedges'][number], nodes: Pt[]): number {
  const pa = nodes[a.from];
  const pb = nodes[b.from];
  return pa[0] - pb[0] || pa[1] - pb[1] || nodes[a.to][0] - nodes[b.to][0] || nodes[a.to][1] - nodes[b.to][1] || a.id - b.id;
}

function splitLongPiece(edges: RoadGraphLike['dedges']): RoadGraphLike['dedges'][] {
  const total = edges.reduce((sum, edge) => sum + edge.len, 0);
  let partCount = Math.ceil(total / MAX_LENGTH_M);
  while (partCount <= edges.length) {
    const parts: RoadGraphLike['dedges'][] = [];
    let start = 0;
    let possible = true;
    for (let part = 0; part < partCount; part += 1) {
      const remainingParts = partCount - part;
      if (remainingParts === 1) {
        const last = edges.slice(start);
        const lastLength = last.reduce((sum, edge) => sum + edge.len, 0);
        if (lastLength > MAX_LENGTH_M) {
          possible = false;
          break;
        }
        parts.push(last);
        break;
      }

      const remainingLength = edges.slice(start).reduce((sum, edge) => sum + edge.len, 0);
      const target = remainingLength / remainingParts;
      const lastEnd = edges.length - (remainingParts - 1);
      let candidateLength = 0;
      let bestEnd = -1;
      let bestDifference = Infinity;
      for (let end = start + 1; end <= lastEnd; end += 1) {
        candidateLength += edges[end - 1]?.len ?? 0;
        if (candidateLength > MAX_LENGTH_M) break;
        const remaining = remainingLength - candidateLength;
        if (remaining > MAX_LENGTH_M * (remainingParts - 1)) continue;
        const difference = Math.abs(candidateLength - target);
        if (difference < bestDifference) {
          bestDifference = difference;
          bestEnd = end;
        }
      }
      if (bestEnd < 0) {
        possible = false;
        break;
      }
      parts.push(edges.slice(start, bestEnd));
      start = bestEnd;
    }
    if (possible && parts.length === partCount) return parts;
    partCount += 1;
  }
  throw new Error('Could not partition a directed edge chain into segments within the 2,500 m limit.');
}

function mergeAndSplitPieces(
  pieces: RoadGraphLike['dedges'][][],
  roadLengthM: number,
): RoadGraphLike['dedges'][][] {
  const groups: Array<{ edges: RoadGraphLike['dedges']; longEdge: boolean }> = [];
  for (const piece of pieces) {
    let run: RoadGraphLike['dedges'] = [];
    for (const edge of piece) {
      if (edge.len > MAX_LENGTH_M) {
        if (run.length) groups.push({ edges: run, longEdge: false });
        groups.push({ edges: [edge], longEdge: true });
        run = [];
      } else {
        run.push(edge);
      }
    }
    if (run.length) groups.push({ edges: run, longEdge: false });
  }

  if (roadLengthM >= MIN_LENGTH_M) {
    let index = 0;
    while (index < groups.length && groups.length > 1) {
      const current = groups[index];
      if (!current || current.longEdge || current.edges.reduce((sum, edge) => sum + edge.len, 0) >= MIN_LENGTH_M) {
        index += 1;
        continue;
      }
      if (index > 0) {
        const previous = groups[index - 1];
        if (previous) {
          previous.edges.push(...current.edges);
          previous.longEdge = previous.longEdge || current.longEdge;
        }
        groups.splice(index, 1);
        index = Math.max(0, index - 1);
      } else {
        const next = groups[index + 1];
        if (next) {
          next.edges.unshift(...current.edges);
          next.longEdge = next.longEdge || current.longEdge;
        }
        groups.splice(index, 1);
      }
    }
  }

  const result: RoadGraphLike['dedges'][] = [];
  let pending: RoadGraphLike['dedges'][][] = [];
  const flush = () => {
    for (const piece of mergeShortPieces(pending, roadLengthM)) result.push(...splitLongPiece(piece));
    pending = [];
  };
  for (const group of groups) {
    if (group.longEdge) {
      flush();
      result.push(group.edges);
    } else {
      pending.push(group.edges);
    }
  }
  flush();
  return result;
}

function mergeShortPieces(
  pieces: RoadGraphLike['dedges'][][],
  roadLengthM: number,
): RoadGraphLike['dedges'][][] {
  if (roadLengthM < MIN_LENGTH_M) return pieces;
  const merged = pieces.map((piece) => [...piece]);
  let index = 0;
  while (index < merged.length && merged.length > 1) {
    const pieceLength = merged[index]?.reduce((sum, edge) => sum + edge.len, 0) ?? 0;
    if (pieceLength >= MIN_LENGTH_M) {
      index += 1;
      continue;
    }
    if (index === 0) {
      const next = merged[1];
      if (next) next.unshift(...(merged.shift() ?? []));
    } else {
      const previous = merged[index - 1];
      if (previous) previous.push(...(merged[index] ?? []));
      merged.splice(index, 1);
      index -= 1;
    }
  }
  return merged;
}

function makeTrails(
  edges: RoadGraphLike['dedges'],
  nodes: Pt[],
): EdgeChainPiece[] {
  const incoming = new Map<number, RoadGraphLike['dedges']>();
  const outgoing = new Map<number, RoadGraphLike['dedges']>();
  for (const edge of edges) {
    const arriving = incoming.get(edge.to) ?? [];
    arriving.push(edge);
    incoming.set(edge.to, arriving);
    const departing = outgoing.get(edge.from) ?? [];
    departing.push(edge);
    outgoing.set(edge.from, departing);
  }

  const successor = new Map<number, number>();
  const predecessor = new Set<number>();
  const nodesWithEdges = new Set([...incoming.keys(), ...outgoing.keys()]);
  for (const node of nodesWithEdges) {
    const arriving = [...(incoming.get(node) ?? [])].sort((a, b) => stableEdgeOrder(a, b, nodes));
    const unpaired = [...(outgoing.get(node) ?? [])].sort((a, b) => stableEdgeOrder(a, b, nodes));
    for (const edge of arriving) {
      const direction = bearing(nodes[edge.from]!, nodes[edge.to]!);
      let bestIndex = -1;
      let bestTurn = Infinity;
      for (let index = 0; index < unpaired.length; index += 1) {
        const next = unpaired[index];
        if (!next || next.edge === edge.edge) continue;
        const nextDirection = bearing(nodes[next.from]!, nodes[next.to]!);
        const turn = Math.abs(((direction - nextDirection + 540) % 360) - 180);
        if (turn < bestTurn) {
          bestTurn = turn;
          bestIndex = index;
        }
      }
      if (bestIndex >= 0) {
        const next = unpaired.splice(bestIndex, 1)[0];
        if (next) {
          successor.set(edge.id, next.id);
          predecessor.add(next.id);
        }
      }
    }
  }
  const byId = new Map(edges.map((edge) => [edge.id, edge]));
  const orderedEdges = [...edges].sort((a, b) => stableEdgeOrder(a, b, nodes));
  const visited = new Set<number>();
  const trails: EdgeChainPiece[] = [];
  const walk = (start: RoadGraphLike['dedges'][number]) => {
    const chain: RoadGraphLike['dedges'] = [];
    let current: RoadGraphLike['dedges'][number] | undefined = start;
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      chain.push(current);
      const nextId = successor.get(current.id);
      current = nextId === undefined ? undefined : byId.get(nextId);
    }
    if (chain.length === 0) return;

    trails.push({ edges: chain, dir: directionFor(chain, nodes) });
  };

  for (const edge of orderedEdges) if (!predecessor.has(edge.id)) walk(edge);
  for (const edge of orderedEdges) if (!visited.has(edge.id)) walk(edge);
  return trails;
}

/** Builds segments without file I/O so tests can run it repeatedly in memory. */
export function buildSegments(graph: RoadGraphLike, roads: RoadRecord[]): Segment[] {
  const roadById = new Map(roads.map((road) => [road.id, road]));
  const edgesByRoad = new Map<string, RoadGraphLike['dedges']>();
  const majorNodesByRoad = new Map<string, Set<number>>();
  const eligibleRoadIds = new Set(roads.filter((road) => MAIN_TYPES.has(road.type)).map((road) => road.id));

  for (const edge of graph.dedges) {
    if (!edge.roadId || !eligibleRoadIds.has(edge.roadId)) continue;
    const list = edgesByRoad.get(edge.roadId) ?? [];
    list.push(edge);
    edgesByRoad.set(edge.roadId, list);
  }
  const roadIdsByNode = new Map<number, Set<string>>();
  for (const edge of graph.dedges) {
    if (!edge.roadId || !eligibleRoadIds.has(edge.roadId)) continue;
    for (const node of [edge.from, edge.to]) {
      const ids = roadIdsByNode.get(node) ?? new Set<string>();
      ids.add(edge.roadId);
      roadIdsByNode.set(node, ids);
    }
  }
  for (const [node, roadIds] of roadIdsByNode) {
    if (roadIds.size < 2) continue;
    for (const roadId of roadIds) {
      if (!eligibleRoadIds.has(roadId)) continue;
      const major = majorNodesByRoad.get(roadId) ?? new Set<number>();
      major.add(node);
      majorNodesByRoad.set(roadId, major);
    }
  }

  const output: Segment[] = [];
  for (const [roadId, roadEdges] of edgesByRoad) {
    const road = roadById.get(roadId);
    if (!road) continue;
    const trails = makeTrails(roadEdges, graph.nodes);
    for (const trail of trails) {
      const pieces: RoadGraphLike['dedges'][][] = [];
      let current: RoadGraphLike['dedges'] = [];
      trail.edges.forEach((edge, index) => {
        current.push(edge);
        if (majorNodesByRoad.get(roadId)?.has(edge.to) && index < trail.edges.length - 1) {
          pieces.push(current);
          current = [];
        }
      });
      if (current.length) pieces.push(current);
      const chunks = mergeAndSplitPieces(road.lengthM < MIN_LENGTH_M ? [trail.edges] : pieces, road.lengthM);
      for (const chunk of chunks) {
        if (chunk.length) output.push(makeSegment(road, trail.dir, chunk, graph.nodes));
      }
    }
  }
  const merged = mergeAdjacentShortSegments(output, graph, roadById);
  const seenIds = new Set<string>();
  for (const segment of merged) {
    if (seenIds.has(segment.id)) throw new Error(`Stable segment ID collision: ${segment.id}`);
    seenIds.add(segment.id);
  }
  return merged.sort((a, b) => a.roadId.localeCompare(b.roadId) || a.dir.localeCompare(b.dir) || a.id.localeCompare(b.id));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const lower = sorted[middle - 1];
  const upper = sorted[middle];
  return sorted.length % 2 === 0 && lower !== undefined && upper !== undefined ? (lower + upper) / 2 : sorted[middle] ?? 0;
}

export function printStatistics(segments: Segment[], roads: RoadRecord[], fileSize: number): void {
  const lengths = segments.map((segment) => segment.lengthM);
  const totalKm = lengths.reduce((sum, length) => sum + length, 0) / 1000;
  const countByType = new Map<RoadType, number>();
  for (const segment of segments) countByType.set(segment.type, (countByType.get(segment.type) ?? 0) + 1);
  console.log('\n=== build-segments: done ===');
  console.log(`Segments         : ${segments.length}`);
  console.log(`Total length     : ${totalKm.toFixed(1)} km`);
  console.log(`By type          : ${[...countByType].map(([type, count]) => `${type} ${count}`).join(', ')}`);
  console.log(`Length min/median/max: ${(Math.min(...lengths) || 0).toFixed(1)} / ${median(lengths).toFixed(1)} / ${(Math.max(...lengths) || 0).toFixed(1)} m`);
  const indivisibleLong = segments.filter((segment) => segment.lengthM > MAX_LENGTH_M).length;
  if (indivisibleLong > 0) console.log(`Long indivisible edges: ${indivisibleLong} segments (kept intact to preserve unique edge IDs)`);
  console.log('10 longest segments:');
  [...segments].sort((a, b) => b.lengthM - a.lengthM).slice(0, 10).forEach((segment) => {
    console.log(`  ${segment.lengthM.toFixed(1)} m  ${segment.roadName} ${segment.dir}  ${segment.id}`);
  });
  for (const roadName of ['Shahrah-e-Faisal', 'University Road', 'M.A. Jinnah Road']) {
    const road = roads.find((item) => item.name === roadName);
    const counts = { A: 0, B: 0 };
    if (road) for (const segment of segments) if (segment.roadId === road.id) counts[segment.dir] += 1;
    console.log(`${roadName}: dir A ${counts.A}, dir B ${counts.B}`);
  }
  console.log(`File size        : ${(fileSize / 1024 / 1024).toFixed(2)} MB -> ${path.relative(ROOT, OUT_PATH)}`);
  if (fileSize > 3 * 1024 * 1024) console.log('NOTE: edgeIds exceed 3 MB; compact encoding is required.');
}

export function loadInputs(): { graph: RoadGraphLike; roads: RoadRecord[] } {
  for (const file of [GRAPH_PATH, ROADS_PATH]) {
    if (!fs.existsSync(file)) throw new Error(`Missing ${path.relative(ROOT, file)}.`);
  }
  const buffer = fs.readFileSync(GRAPH_PATH);
  const graph = parseRoadGraphBinary(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
  if (!graph) throw new Error('road_graph.bin has an unsupported or invalid format.');
  const roads = readRoads(JSON.parse(fs.readFileSync(ROADS_PATH, 'utf8')) as unknown);
  return { graph, roads };
}

export function runBuilder(): Segment[] {
  const { graph, roads } = loadInputs();
  const segments = buildSegments(graph, roads);
  const json = JSON.stringify(segments);
  fs.writeFileSync(OUT_PATH, json);
  printStatistics(segments, roads, Buffer.byteLength(json));
  return segments;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runBuilder();
  } catch (error) {
    console.error(`build-segments failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
