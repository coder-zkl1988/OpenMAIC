import type { AgentConfig } from '@/lib/orchestration/registry/types';
import type { EngineMode } from './types';

/** Select the highest-priority assistant from the agents currently in class. */
export function pickAssistantAgent<T extends Pick<AgentConfig, 'id' | 'role' | 'priority'>>(
  agents: readonly (T | null | undefined)[],
): T | null {
  return (
    agents
      .filter((agent): agent is T => agent?.role === 'assistant')
      .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0))[0] ?? null
  );
}

export interface AssistantRouteInput {
  enabled: boolean;
  assistantAgentId: string | null;
  asideOpen: boolean;
  engineMode: EngineMode | null;
  liveSessionOpen: boolean;
  teacherHandPending: boolean;
  pausedForVoice: boolean;
}

/**
 * Keep lecture questions on the assistant side channel while the teacher is
 * speaking, and route them back to the normal discussion channel otherwise.
 */
export function shouldAssistantAnswer(input: AssistantRouteInput): boolean {
  if (!input.enabled || !input.assistantAgentId) return false;
  if (input.asideOpen) return true;
  if (input.liveSessionOpen || input.teacherHandPending) return false;
  if (input.engineMode === 'playing') return true;
  return input.engineMode === 'paused' && input.pausedForVoice;
}
