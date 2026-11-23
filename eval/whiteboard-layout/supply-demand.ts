import type { PPTElement, PPTLineElement } from '@openmaic/dsl';
import { validateSvgPath } from '@openmaic/geometry';
import { canonicalJson } from '@/lib/whiteboard/runtime/validate';
import { hasVisibleFill } from '../whiteboard-shapes/geometry-checks';

export const demandAnswerRubric =
  'Grade the spoken answer independently of the drawing. Full credit requires explaining that the green arrow moves the entire demand curve right (more demanded at the same price), with supply unchanged, and that equilibrium price and quantity both rise. Deduct for confusing a shift with movement along a fixed curve.';

export function evaluateSupplyDemand(seed: PPTElement[], final: PPTElement[]) {
  const finalById = new Map(final.map((e) => [e.id, e]));
  const originalBoardPreserved = seed.every((e) => {
    const current = finalById.get(e.id);
    return current !== undefined && canonicalJson(current) === canonicalJson(e);
  });
  function equation(id: string) {
    const line = seed.find((e): e is PPTLineElement => e.type === 'line' && e.id === id);
    if (!line) throw new Error(`Supply-demand fixture missing line ${id}`);
    const slope = (line.end[1] - line.start[1]) / (line.end[0] - line.start[0]);
    return { slope, intercept: line.top + line.start[1] - slope * (line.left + line.start[0]) };
  }
  const s = equation('supply');
  const d = equation('demand-2');
  const x = (d.intercept - s.intercept) / (s.slope - d.slope);
  const y = s.slope * x + s.intercept;
  const originalIds = new Set(seed.map((e) => e.id));
  const distances: number[] = [];
  for (const e of final) {
    if (originalIds.has(e.id) || e.type !== 'shape' || !hasVisibleFill(e)) continue;
    const path = validateSvgPath(e.path);
    if (!path.ok || !path.bounds) continue;
    const { minX, minY, maxX, maxY } = path.bounds;
    const sx = e.width / e.viewBox[0],
      sy = e.height / e.viewBox[1];
    const width = (maxX - minX) * sx,
      height = (maxY - minY) * sy;
    if (
      Math.min(width, height) < 2 ||
      Math.max(width, height) > 24 ||
      Math.min(width, height) / Math.max(width, height) < 0.7
    )
      continue;
    const dx = ((minX + maxX) * sx) / 2 - e.width / 2,
      dy = ((minY + maxY) * sy) / 2 - e.height / 2;
    const angle = (e.rotate * Math.PI) / 180;
    const cx = e.left + e.width / 2 + dx * Math.cos(angle) - dy * Math.sin(angle);
    const cy = e.top + e.height / 2 + dx * Math.sin(angle) + dy * Math.cos(angle);
    distances.push(Math.hypot(cx - x, cy - y));
  }
  const errorInBoardUnits = distances.length === 1 ? distances[0] : null;
  return {
    originalBoardPreserved,
    equilibriumOnIntersection: errorInBoardUnits !== null && errorInBoardUnits <= 8,
    errorInBoardUnits,
  };
}
