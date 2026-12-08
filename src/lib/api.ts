// The ONLY import point for data and logic.
export { loadRoads } from './roads';
export { predict, levelOf, LEVEL_COLOR } from './prediction';
export { findAltRoute, MIN_ALT_ROUTE_SAVINGS_MINUTES, shouldShowBetterRoute } from './routing';
export { loadCameras } from './cameras';
export { getSegments, segmentsForRoad, segmentOfEdge } from './segments';
export { edgePoints, getDirectedGraph } from './roadGraph';

export const PREDICTION_NOTE = 'Estimate based on typical Karachi patterns, not live traffic.';
