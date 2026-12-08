'use client';

import { Html, Line } from '@react-three/drei';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useRoadGraph } from '@/lib/roadGraphStore';
import { edgePoints, getDirectedGraph, getSegments } from '@/lib/api';
import type { Pt, Segment } from '@/lib/types';
import * as THREE from 'three';

interface RenderSegment {
  segment: Segment;
  points: [number, number, number][];
  color: string;
}

interface HoveredSegment {
  segment: Segment;
  position: [number, number, number];
}

const SEGMENT_COLORS = ['#40d9ff', '#ffb547'] as const;
const SEGMENT_HEIGHT = 18;

function buildHitGeometry(points: [number, number, number][]): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  const halfWidth = 45;
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1];
    const end = points[index];
    if (!start || !end) continue;
    const dx = end[0] - start[0];
    const dz = end[2] - start[2];
    const length = Math.hypot(dx, dz);
    if (length < 0.001) continue;
    const nx = (-dz / length) * halfWidth;
    const nz = (dx / length) * halfWidth;
    const offset = positions.length / 3;
    positions.push(
      start[0] + nx, start[1], start[2] + nz,
      end[0] + nx, end[1], end[2] + nz,
      start[0] - nx, start[1], start[2] - nz,
      end[0] - nx, end[1], end[2] - nz,
    );
    indices.push(offset, offset + 1, offset + 2, offset + 1, offset + 3, offset + 2);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  return geometry;
}

function SegmentHitRibbon({
  segment,
  points,
  setHovered,
}: {
  segment: Segment;
  points: [number, number, number][];
  setHovered: Dispatch<SetStateAction<HoveredSegment | null>>;
}) {
  const geometry = useMemo(() => buildHitGeometry(points), [points]);
  useEffect(() => () => geometry.dispose(), [geometry]);

  const handlePointer = (event: { stopPropagation: () => void; point: THREE.Vector3 }) => {
    event.stopPropagation();
    setHovered({ segment, position: [event.point.x, SEGMENT_HEIGHT + 100, event.point.z] });
    document.body.style.cursor = 'pointer';
  };

  return (
    <mesh
      geometry={geometry}
      renderOrder={32}
      onPointerOver={handlePointer}
      onPointerMove={handlePointer}
      onPointerOut={(event) => {
        event.stopPropagation();
        setHovered((current) => current?.segment.id === segment.id ? null : current);
        document.body.style.cursor = '';
      }}
    >
      <meshBasicMaterial colorWrite={false} transparent opacity={0} depthTest={false} depthWrite={false} side={THREE.DoubleSide} />
    </mesh>
  );
}

function orderedSegments(segments: Segment[], graph: NonNullable<ReturnType<typeof getDirectedGraph>>): Segment[] {
  const grouped = new Map<string, Segment[]>();
  for (const segment of segments) {
    const key = `${segment.roadId}|${segment.dir}`;
    const group = grouped.get(key) ?? [];
    group.push(segment);
    grouped.set(key, group);
  }

  const result: Segment[] = [];
  for (const group of grouped.values()) {
    const ranges = new Map<Segment, { from: number; to: number }>();
    for (const segment of group) {
      const first = graph.dedges[segment.edgeIds[0] ?? -1];
      const last = graph.dedges[segment.edgeIds[segment.edgeIds.length - 1] ?? -1];
      if (first && last) ranges.set(segment, { from: first.from, to: last.to });
    }
    const remaining = new Set(group);
    while (remaining.size > 0) {
      const starts = [...remaining].filter((candidate) => {
        const range = ranges.get(candidate);
        return !!range && ![...remaining].some((other) => other !== candidate && ranges.get(other)?.to === range.from);
      });
      let current = (starts.length ? starts : [...remaining]).sort((a, b) => a.id.localeCompare(b.id))[0];
      while (current && remaining.has(current)) {
        result.push(current);
        remaining.delete(current);
        const end = ranges.get(current)?.to;
        current = [...remaining]
          .filter((candidate) => ranges.get(candidate)?.from === end)
          .sort((a, b) => a.id.localeCompare(b.id))[0];
      }
    }
  }
  return result;
}

function boundaryPoints(segments: Segment[]): Pt[] {
  const unique = new Map<string, Pt>();
  for (const segment of segments) {
    for (const point of [segment.from, segment.to]) {
      unique.set(`${Math.round(point[0] * 10)},${Math.round(point[1] * 10)}`, point);
    }
  }
  return [...unique.values()];
}

export function SegmentDebug() {
  const graphStatus = useRoadGraph((state) => state.status);
  const [segments, setSegments] = useState<Segment[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hovered, setHovered] = useState<HoveredSegment | null>(null);
  const markerRef = useRef<THREE.InstancedMesh>(null);
  const markerGeometry = useMemo(() => new THREE.SphereGeometry(1, 8, 6), []);
  const markerMaterial = useMemo(
    () => new THREE.MeshBasicMaterial({ color: '#f6f2ea', depthTest: false, toneMapped: false }),
    [],
  );

  useEffect(() => {
    let active = true;
    void getSegments()
      .then((loadedSegments) => {
        if (active) setSegments(loadedSegments);
      })
      .catch((error: unknown) => {
        if (active) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => () => {
    markerGeometry.dispose();
    markerMaterial.dispose();
  }, [markerGeometry, markerMaterial]);

  const graph = getDirectedGraph();
  const rendered = useMemo(() => {
    if (!segments || !graph) return [];
    const result: RenderSegment[] = [];
    let activeChain = '';
    let sequence = 0;
    for (const segment of orderedSegments(segments, graph)) {
      const chain = `${segment.roadId}|${segment.dir}`;
      if (chain !== activeChain) {
        activeChain = chain;
        sequence = 0;
      }
      const path: Pt[] = [];
      for (const edgeId of segment.edgeIds) {
        const edge = graph.dedges[edgeId];
        if (!edge) continue;
        for (const point of edgePoints(graph, edge)) {
          const previous = path[path.length - 1];
          if (!previous || Math.hypot(previous[0] - point[0], previous[1] - point[1]) > 0.001) path.push(point);
        }
      }
      const linePoints = (path.length >= 2 ? path : [segment.from, segment.to])
        .map(([x, y]) => [x, SEGMENT_HEIGHT, -y] as [number, number, number]);
      result.push({ segment, points: linePoints, color: SEGMENT_COLORS[sequence % SEGMENT_COLORS.length] });
      sequence += 1;
    }
    return result;
  }, [graph, segments]);

  const markers = useMemo(() => segments ? boundaryPoints(segments) : [], [segments]);
  useEffect(() => {
    const mesh = markerRef.current;
    if (!mesh) return;
    const transform = new THREE.Object3D();
    markers.forEach(([x, y], index) => {
      transform.position.set(x, SEGMENT_HEIGHT + 2, -y);
      transform.scale.setScalar(18);
      transform.updateMatrix();
      mesh.setMatrixAt(index, transform.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  }, [markers]);

  if (loadError) {
    return <Html position={[0, 250, 0]} center><div style={{ color: '#ffb4ab', background: '#0f1729', padding: '8px 12px', borderRadius: 8 }}>{loadError}</div></Html>;
  }
  if (graphStatus === 'error' && !graph) {
    return <Html position={[0, 250, 0]} center><div style={{ color: '#ffb4ab', background: '#0f1729', padding: '8px 12px', borderRadius: 8 }}>The directed road graph could not be loaded.</div></Html>;
  }
  if (segments && !graph) {
    return <Html position={[0, 250, 0]} center><div style={{ color: '#f6f2ea', background: '#0f1729', padding: '8px 12px', borderRadius: 8 }}>Waiting for the directed road graph…</div></Html>;
  }

  return (
    <group renderOrder={30}>
      {rendered.map(({ segment, points, color }) => (
        <group key={segment.id}>
          <Line
            points={points}
            color={color}
            lineWidth={4}
            depthTest={false}
            depthWrite={false}
            toneMapped={false}
            renderOrder={30}
            raycast={() => null}
          />
          <SegmentHitRibbon segment={segment} points={points} setHovered={setHovered} />
        </group>
      ))}
      {markers.length > 0 && (
        <instancedMesh
          ref={markerRef}
          args={[markerGeometry, markerMaterial, markers.length]}
          frustumCulled={false}
          raycast={() => null}
          renderOrder={31}
        />
      )}
      {hovered && (
        <Html position={hovered.position} style={{ pointerEvents: 'none' }}>
          <div style={{ transform: 'translate(12px, 12px)', background: 'rgba(15,23,41,.95)', border: '1px solid #334155', borderRadius: 8, color: '#f6f2ea', padding: '7px 10px', fontSize: 12, whiteSpace: 'nowrap', boxShadow: '0 12px 32px rgba(0,0,0,.3)' }}>
            <div style={{ fontWeight: 700 }}>{hovered.segment.roadName} · {hovered.segment.dir}</div>
            <div style={{ color: '#cbd5e1', marginTop: 2 }}>{hovered.segment.id}</div>
            <div style={{ color: '#94a3b8', marginTop: 2 }}>{hovered.segment.lengthM.toFixed(0)} m</div>
          </div>
        </Html>
      )}
    </group>
  );
}
