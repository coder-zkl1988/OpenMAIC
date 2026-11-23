import { describe, expect, it } from 'vitest';
import type { PPTElement, PPTShapeElement } from '@openmaic/dsl';
import fixture from '@/eval/whiteboard-layout/scenarios/demand-shift-follow-up.json';
import { evaluateSupplyDemand } from '@/eval/whiteboard-layout/supply-demand';

const seed = fixture.initialStoreState.whiteboardElements as PPTElement[];
const point: PPTShapeElement = {
  id: 'E2',
  type: 'shape',
  left: 335,
  top: 215,
  width: 10,
  height: 10,
  rotate: 0,
  path: 'M 5 0 A 5 5 0 1 1 5 10 A 5 5 0 1 1 5 0 Z',
  viewBox: [10, 10],
  fill: '#2e70aa',
  fixedRatio: true,
};

describe('demand-shift follow-up', () => {
  it('checks the plotted intersection independently of preserving the original diagram', () => {
    expect(evaluateSupplyDemand(seed, [...seed, point])).toEqual({
      originalBoardPreserved: true,
      equilibriumOnIntersection: true,
      errorInBoardUnits: 0,
    });
    expect(evaluateSupplyDemand(seed, [...seed, { ...point, left: 400 }])).toEqual({
      originalBoardPreserved: true,
      equilibriumOnIntersection: false,
      errorInBoardUnits: 65,
    });
    expect(evaluateSupplyDemand(seed, [point])).toMatchObject({
      originalBoardPreserved: false,
      equilibriumOnIntersection: true,
    });
    expect(evaluateSupplyDemand(seed, [...seed, { ...point, fill: 'transparent' }])).toMatchObject({
      equilibriumOnIntersection: false,
      errorInBoardUnits: null,
    });
  });
});
