import { edgePoints, type DirectedGraph } from '../src/lib/roadGraph';
import { MAP_PROJECTION_ORIGIN } from '../src/lib/projection';
import type { Pt, Segment } from '../src/lib/types';

function samePoint(a: Pt, b: Pt): boolean {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.1;
}

export function segmentGeometry(segment: Segment, graph: DirectedGraph): Pt[] {
  const points: Pt[] = [];
  for (const edgeId of segment.edgeIds) {
    const edge = graph.dedges[edgeId];
    if (!edge || edge.id !== edgeId) throw new Error(`Segment ${segment.id} references missing directed edge ${edgeId}.`);
    const pointsForEdge = edgePoints(graph, edge);
    for (const point of pointsForEdge) {
      if (!points.length || !samePoint(points[points.length - 1]!, point)) points.push(point);
    }
  }
  if (points.length < 2) throw new Error(`Segment ${segment.id} has no usable road geometry.`);
  return points;
}

export function joinGeometries(geometries: Pt[][]): Pt[] {
  const result: Pt[] = [];
  for (const geometry of geometries) {
    for (const point of geometry) {
      if (!result.length || !samePoint(result[result.length - 1]!, point)) result.push(point);
    }
  }
  return result;
}

export function thinPoints(points: Pt[], minimumSpacingM = 50): Pt[] {
  if (points.length <= 2) return points;
  const thinned = [points[0]!];
  let distanceSinceLast = 0;
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1]!;
    const point = points[index]!;
    distanceSinceLast += Math.hypot(point[0] - previous[0], point[1] - previous[1]);
    if (distanceSinceLast >= minimumSpacingM) {
      thinned.push(point);
      distanceSinceLast = 0;
    }
  }
  const last = points[points.length - 1]!;
  if (!samePoint(thinned[thinned.length - 1]!, last)) thinned.push(last);
  return thinned;
}

export function toLatLon([x, y]: Pt): { latitude: number; longitude: number } {
  const latitude = MAP_PROJECTION_ORIGIN.lat0 + y / 110540;
  const metresPerDegreeLon = 111320 * Math.cos((MAP_PROJECTION_ORIGIN.lat0 * Math.PI) / 180);
  const longitude = MAP_PROJECTION_ORIGIN.lon0 + x / metresPerDegreeLon;
  return { latitude: Number(latitude.toFixed(6)), longitude: Number(longitude.toFixed(6)) };
}
