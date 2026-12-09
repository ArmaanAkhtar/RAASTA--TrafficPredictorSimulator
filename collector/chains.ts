import { edgePoints, type DirectedGraph } from '../src/lib/roadGraph';
import type { Pt, Segment } from '../src/lib/types';

const ENDPOINT_TOLERANCE_M = 50;
const MAX_CONNECTOR_LENGTH_M = 300;
const MIN_OBSERVATION_LENGTH_M = 400;

export interface ChainLink {
  fromSegmentId: string;
  toSegmentId: string;
  gapM: number;
  reason: 'same-graph-node' | 'within-50m' | 'directed-road-path';
  geometry: Pt[];
  connectorLengthM: number;
}

export interface RoadChain {
  roadId: string;
  roadName: string;
  dir: Segment['dir'];
  segments: Segment[];
  links: ChainLink[];
}

export interface RouteLegGroup {
  segments: Segment[];
  recordSegment: Segment | null;
  fromLatLon: [number, number];
  toLatLon: [number, number];
  lengthM: number;
  geometry: Pt[];
}

interface LinkCandidate extends ChainLink {
  priority: number;
  turn: number;
}

function distance(a: readonly number[], b: readonly number[]): number {
  return Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0));
}

function segmentOrder(a: Segment, b: Segment): number {
  return a.id.localeCompare(b.id);
}

function turnDifference(a: Segment, b: Segment): number {
  const aHeading = Math.atan2(a.to[1] - a.from[1], a.to[0] - a.from[0]);
  const bHeading = Math.atan2(b.to[1] - b.from[1], b.to[0] - b.from[0]);
  return Math.abs(Math.atan2(Math.sin(bHeading - aHeading), Math.cos(bHeading - aHeading)));
}

function segmentNodes(segment: Segment, graph: DirectedGraph): [number, number] | null {
  const first = graph.dedges[segment.edgeIds[0] ?? -1];
  const last = graph.dedges[segment.edgeIds[segment.edgeIds.length - 1] ?? -1];
  return first && last ? [first.from, last.to] : null;
}

function edgeCanConnectRoad(edge: DirectedGraph['dedges'][number], roadId: string): boolean {
  return edge.roadId === roadId || (!edge.main && edge.cls <= 1);
}

function findDirectedPath(
  fromNode: number,
  targets: Map<number, Segment[]>,
  roadId: string,
  graph: DirectedGraph,
): { target: Segment; lengthM: number; geometry: Pt[] } | null {
  const distances = new Map<number, number>([[fromNode, 0]]);
  const previous = new Map<number, { node: number; edgeId: number }>();
  const queue: Array<{ node: number; distanceM: number }> = [{ node: fromNode, distanceM: 0 }];
  const visited = new Set<number>();
  let match: { target: Segment; lengthM: number; targetNode: number } | null = null;

  while (queue.length) {
    queue.sort((a, b) => b.distanceM - a.distanceM);
    const current = queue.pop();
    if (!current || visited.has(current.node)) continue;
    visited.add(current.node);
    if (current.distanceM > MAX_CONNECTOR_LENGTH_M) break;
    if (current.node !== fromNode) {
      const target = targets.get(current.node)?.[0];
      if (target) {
        match = { target, lengthM: current.distanceM, targetNode: current.node };
        break;
      }
    }

    for (const edge of graph.out[current.node] ?? []) {
      if (!edgeCanConnectRoad(edge, roadId)) continue;
      const nextDistance = current.distanceM + edge.len;
      if (nextDistance > MAX_CONNECTOR_LENGTH_M || nextDistance >= (distances.get(edge.to) ?? Infinity)) continue;
      distances.set(edge.to, nextDistance);
      previous.set(edge.to, { node: current.node, edgeId: edge.id });
      queue.push({ node: edge.to, distanceM: nextDistance });
    }
  }

  if (!match) return null;
  const edgeIds: number[] = [];
  let node = match.targetNode;
  while (node !== fromNode) {
    const link = previous.get(node);
    if (!link) return null;
    edgeIds.push(link.edgeId);
    node = link.node;
  }
  edgeIds.reverse();
  const geometry: Pt[] = [];
  for (const edgeId of edgeIds) {
    const edge = graph.dedges[edgeId];
    if (!edge) continue;
    for (const point of edgePoints(graph, edge)) {
      if (!geometry.length || distance(geometry[geometry.length - 1]!, point) >= 0.1) geometry.push(point);
    }
  }
  return { target: match.target, lengthM: match.lengthM, geometry };
}

function findLinkCandidates(segments: Segment[], graph?: DirectedGraph): LinkCandidate[] {
  const candidates: LinkCandidate[] = [];
  const startNodes = new Map<string, [number, number] | null>();
  const endNodes = new Map<string, [number, number] | null>();
  if (graph) {
    for (const segment of segments) {
      startNodes.set(segment.id, segmentNodes(segment, graph));
      endNodes.set(segment.id, segmentNodes(segment, graph));
    }
  }

  for (const from of segments) {
    const targetNodes = new Map<number, Segment[]>();
    if (graph) {
      for (const target of segments) {
        if (target === from || target.roadId !== from.roadId || target.dir !== from.dir) continue;
        const nodes = startNodes.get(target.id);
        if (!nodes) continue;
        const list = targetNodes.get(nodes[0]) ?? [];
        list.push(target);
        targetNodes.set(nodes[0], list);
      }
      for (const targets of targetNodes.values()) targets.sort(segmentOrder);
    }

    const [fromNode, fromEndNode] = endNodes.get(from.id) ?? [];
    const sameRoadTargets = segments.filter((target) =>
      target !== from && target.roadId === from.roadId && target.dir === from.dir,
    );
    for (const to of sameRoadTargets) {
      const [toStartNode] = startNodes.get(to.id) ?? [];
      const gapM = distance(from.to, to.from);

      if (graph && fromEndNode !== undefined && toStartNode !== undefined && fromEndNode === toStartNode) {
        candidates.push({
          fromSegmentId: from.id,
          toSegmentId: to.id,
          gapM,
          reason: 'same-graph-node',
          geometry: [],
          connectorLengthM: 0,
          priority: 0,
          turn: turnDifference(from, to),
        });
      } else if (gapM <= ENDPOINT_TOLERANCE_M) {
        candidates.push({
          fromSegmentId: from.id,
          toSegmentId: to.id,
          gapM,
          reason: 'within-50m',
          geometry: [from.to, to.from],
          connectorLengthM: gapM,
          priority: 1,
          turn: turnDifference(from, to),
        });
      }
    }

    if (graph && fromEndNode !== undefined && fromNode !== undefined && targetNodes.size > 0) {
      const path = findDirectedPath(fromEndNode, targetNodes, from.roadId, graph);
      if (path && !candidates.some((candidate) =>
        candidate.fromSegmentId === from.id && candidate.toSegmentId === path.target.id,
      )) {
        candidates.push({
          fromSegmentId: from.id,
          toSegmentId: path.target.id,
          gapM: distance(from.to, path.target.from),
          reason: 'directed-road-path',
          geometry: path.geometry,
          connectorLengthM: path.lengthM,
          priority: 2,
          turn: turnDifference(from, path.target),
        });
      }
    }
  }
  return candidates.sort((a, b) =>
    a.priority - b.priority || a.gapM - b.gapM || a.turn - b.turn ||
    a.fromSegmentId.localeCompare(b.fromSegmentId) || a.toSegmentId.localeCompare(b.toSegmentId),
  );
}

function chainsFromCandidates(segments: Segment[], candidates: LinkCandidate[]): RoadChain[] {
  const byId = new Map(segments.map((segment) => [segment.id, segment]));
  const successor = new Map<string, LinkCandidate>();
  const predecessor = new Set<string>();
  for (const candidate of candidates) {
    if (successor.has(candidate.fromSegmentId) || predecessor.has(candidate.toSegmentId)) continue;
    successor.set(candidate.fromSegmentId, candidate);
    predecessor.add(candidate.toSegmentId);
  }

  const visited = new Set<string>();
  const chains: RoadChain[] = [];
  const walk = (start: Segment) => {
    const chainSegments: Segment[] = [];
    const links: ChainLink[] = [];
    let current: Segment | undefined = start;
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      chainSegments.push(current);
      const link = successor.get(current.id);
      if (!link) break;
      const next = byId.get(link.toSegmentId);
      if (!next || visited.has(next.id)) break;
      links.push({
        fromSegmentId: link.fromSegmentId,
        toSegmentId: link.toSegmentId,
        gapM: link.gapM,
        reason: link.reason,
        geometry: link.geometry,
        connectorLengthM: link.connectorLengthM,
      });
      current = next;
    }
    if (!chainSegments.length) return;
    chains.push({
      roadId: start.roadId,
      roadName: start.roadName,
      dir: start.dir,
      segments: chainSegments,
      links,
    });
  };

  const starts = segments.filter((segment) => !predecessor.has(segment.id)).sort(segmentOrder);
  for (const start of starts) walk(start);
  for (const segment of [...segments].sort(segmentOrder)) if (!visited.has(segment.id)) walk(segment);
  return chains.sort((a, b) =>
    a.roadName.localeCompare(b.roadName) || a.dir.localeCompare(b.dir) ||
    (a.segments[0]?.id ?? '').localeCompare(b.segments[0]?.id ?? ''),
  );
}

/** Reproduces the original endpoint-only chain count for before/after diagnostics. */
export function buildEndpointChains(segments: Segment[]): RoadChain[] {
  const candidates: LinkCandidate[] = [];
  for (const from of segments) {
    for (const to of segments) {
      if (from === to || from.roadId !== to.roadId || from.dir !== to.dir) continue;
      const gapM = distance(from.to, to.from);
      if (gapM > 1) continue;
      candidates.push({
        fromSegmentId: from.id,
        toSegmentId: to.id,
        gapM,
        reason: 'within-50m',
        geometry: [from.to, to.from],
        connectorLengthM: gapM,
        priority: 0,
        turn: turnDifference(from, to),
      });
    }
  }
  candidates.sort((a, b) =>
    a.turn - b.turn || a.fromSegmentId.localeCompare(b.fromSegmentId) || a.toSegmentId.localeCompare(b.toSegmentId),
  );
  return chainsFromCandidates(segments, candidates);
}

/** Build connected, deterministic directed road chains, optionally using the road graph to bridge gaps. */
export function buildChains(segments: Segment[], graph?: DirectedGraph): RoadChain[] {
  return chainsFromCandidates(segments, findLinkCandidates(segments, graph));
}

/** Each segment remains its own leg; short-segment legs are routed but never observed. */
export function groupChainSegments(segments: Segment[], links: ChainLink[] = []): RouteLegGroup[] {
  const linkByFrom = new Map(links.map((link) => [link.fromSegmentId, link]));
  const groups: RouteLegGroup[] = [];
  segments.forEach((segment, index) => {
    groups.push({
      segments: [segment],
      recordSegment: segment.lengthM >= MIN_OBSERVATION_LENGTH_M ? segment : null,
      fromLatLon: segment.fromLatLon,
      toLatLon: segment.toLatLon,
      lengthM: segment.lengthM,
      geometry: [],
    });

    const next = segments[index + 1];
    const link = linkByFrom.get(segment.id);
    if (!next || !link || link.connectorLengthM <= 0.1 || link.geometry.length < 2) return;
    groups.push({
      segments: [],
      recordSegment: null,
      fromLatLon: segment.toLatLon,
      toLatLon: next.fromLatLon,
      lengthM: link.connectorLengthM,
      geometry: link.geometry,
    });
  });
  return groups;
}

/** Each URL has at most 150 waypoints, yielding at most 149 route legs. */
export function splitLegGroups(groups: RouteLegGroup[], maxWaypoints = 150): RouteLegGroup[][] {
  if (!Number.isInteger(maxWaypoints) || maxWaypoints < 2) {
    throw new Error('A route request needs at least two waypoints.');
  }
  const legsPerRequest = maxWaypoints - 1;
  const chunks: RouteLegGroup[][] = [];
  for (let start = 0; start < groups.length; start += legsPerRequest) {
    chunks.push(groups.slice(start, start + legsPerRequest));
  }
  return chunks;
}

export function routeGeometryForGroups(
  groups: RouteLegGroup[],
  geometryForSegment: (segment: Segment) => Pt[],
): Pt[] {
  const points: Pt[] = [];
  for (const group of groups) {
    const geometry = group.segments.length
      ? group.segments.flatMap(geometryForSegment)
      : group.geometry;
    for (const point of geometry) {
      if (!points.length || distance(points[points.length - 1]!, point) >= 0.1) points.push(point);
    }
  }
  return points;
}
