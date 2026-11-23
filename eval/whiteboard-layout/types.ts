import type { PPTElement } from '@openmaic/dsl';
import type { Stage, Scene } from '@/lib/types/stage';

// ==================== Scenario ====================

export interface EvalTurn {
  userMessage: string;
  checkpoint?: boolean;
  referenceElementId?: string;
  supplyDemandCheck?: boolean;
}

export interface EvalScenario {
  id: string;
  name: string;
  description: string;
  tags: string[];
  initialStoreState: {
    stage: Stage | null;
    scenes: Scene[];
    currentSceneId: string | null;
    whiteboardElements?: PPTElement[];
  };
  config: {
    agentIds: string[];
    sessionType: 'qa' | 'discussion';
  };
  turns: EvalTurn[];
  model?: string;
  repeat?: number;
}

// ==================== Scoring ====================

export interface DimensionScore {
  score: number;
  reason: string;
}

export interface VlmScore {
  answer_correctness?: DimensionScore;
  readability: DimensionScore;
  overlap: DimensionScore;
  rendering_correctness: DimensionScore;
  content_completeness: DimensionScore;
  layout_logic: DimensionScore;
  overall: number;
  issues: string[];
}

// ==================== Results ====================

export interface CheckpointResult {
  turnIndex: number;
  screenshotPath: string;
  /** null when VLM scoring failed — screenshot is still preserved. */
  score: VlmScore | null;
  elements: PPTElement[];
  answer?: string;
  supplyDemand?: {
    originalBoardPreserved: boolean;
    equilibriumOnIntersection: boolean;
    errorInBoardUnits: number | null;
  };
}

export interface ScenarioRunResult {
  scenarioId: string;
  runIndex: number;
  model: string;
  checkpoints: CheckpointResult[];
  /** Per-turn wall-clock latency (ms) of the Pi request, from send until its actions settle. */
  turnDurationsMs?: number[];
  firstDrawEventMs?: (number | null)[];
  error?: string;
}

export interface EvalReport {
  timestamp: string;
  model: string;
  scenarios: ScenarioRunResult[];
}
