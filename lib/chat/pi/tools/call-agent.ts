import {
  listClassroomSkills,
  availableSkillsPromptBlock,
  createNativeSkillReadTool,
} from '@/lib/server/agent-runtime/skills';
import { createChildTailStateTransform } from '../child-tail-state';
import type { WhiteboardPreview } from '@/lib/chat/pi/whiteboard-preview';
import { formatChildResult } from './child-result';
import { createAbortableSend } from '../send';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type Static } from 'typebox';
import type { LanguageModel } from 'ai';
import { nanoid } from 'nanoid';
import { buildAgent } from '@/lib/agent/runtime/build-agent';
import {
  getAgentToolAttemptKey,
  type AgentLifecycleObserver,
  type ToolEventObserver,
} from '@/lib/agent/runtime/tool-observer';
import { runNativeChild } from '@/lib/agent/runtime/run-native-child';
import { AgentToolTimeoutError } from '@/lib/agent/runtime/tool-timeout';
import { createCallLlmStreamFn } from '@/lib/agent/runtime/stream-fn';
import {
  createParserState,
  finalizeParser,
  looksLikeStructuredFragment,
  parseStructuredChunk,
  type ParseResult,
} from '@/lib/chat/structured-output';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import type { AgentTurnSummary, WhiteboardActionRecord } from '@/lib/orchestration/types';
import type { ThinkingConfig } from '@/lib/types/provider';
import type { ChildRuntimeMode } from '../child-runtime';
import type { DirectorSceneEvidenceMetadata } from './read-scene';
import { buildNativeWebSearchTool, type NativeWebSearchConfig } from './web-search';
import type { ClassroomFetchUrlOptions } from '@/lib/server/agent-runtime/fetch-url';
import {
  CAST_REASONS,
  isCastReason,
  type CastReason,
  type PiCastingMode,
  type PiChildTurnStub,
} from '@/lib/types/chat';
import { sumAssistantUsage, type ChildTurnMeta, type ChildTurnUsage } from '../casting-log';
import { isAsideToLecture } from '../config';
import type { ParsedAction, StatelessChatRequest } from '@/lib/types/chat';
import {
  getCoursePageStatus,
  buildChildPrompt,
  buildChildTurnPrompt,
  buildNativeChildPrompt,
  buildNativeChildTurnPrompt,
  createVisibleSpeechDeltaSanitizer,
  extractLastAssistantText,
  sanitizeVisibleSpeech,
  toHistoryMessages,
} from '../prompts';
import type { PiStreamFnFactory, SendEvent } from '../types';
import {
  buildChildActionTools,
  createPiWhiteboardRuntimeState,
  type PiWhiteboardRuntimeState,
} from './classroom-actions';
import { buildNativeSpotlightTool } from './native-spotlight';
import { buildNativeWhiteboardTools } from './native-whiteboard';
import { createNativeWhiteboardObservation } from '../whiteboard-observation';
import { legacyShapeCompatibilityError } from '@/lib/whiteboard/legacy-shape';
import type { WhiteboardRuntimeService } from '@/lib/whiteboard/runtime/store';
import type { ElementReferenceEvidence } from '../element-reference';

function buildCallAgentParams(instructionDescription: string) {
  return Type.Object({
    agentId: Type.String({
      description: 'ID of the classroom agent that should speak next.',
    }),
    instruction: Type.String({ description: instructionDescription }),
    // A plain string, so an unknown value never fails the call; it is normalized below
    castReason: Type.Optional(
      Type.String({
        description: `Optional: why this person speaks now, one of: ${CAST_REASONS.join(', ')}. Recorded for analysis only; the agent never sees it.`,
      }),
    ),
  });
}

const CallAgentParams = buildCallAgentParams(
  'The situation and your intent for this turn, in a sentence or two (e.g. "小思 is still unsure about phase; she can voice that confusion"). Do not write their lines or pick their words, and never hand a student a term or fact the lesson has not taught yet: what they say, and how, comes from their own persona and level.',
);
/** castingMode 'legacy': the pre-persona wording (castReason is kept for the A/B comparison) */
const LegacyCallAgentParams = buildCallAgentParams(
  'Specific instruction and context for the selected agent response.',
);

/** A valid castReason, or undefined (an unknown or missing value is ignored) */
export function normalizeCastReason(value: unknown): CastReason | undefined {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : value;
  return isCastReason(normalized) ? normalized : undefined;
}

type CallAgentParams = Static<typeof CallAgentParams>;

type RuntimeEvidenceAttachment<TMetadata> = Readonly<{
  content: string;
  metadata: Readonly<TMetadata>;
}>;

export type RequestStartCurrentScene = Readonly<{
  sceneId: string;
  sceneType: string;
  elementIds: readonly string[];
}>;

type ChildActionTool = ReturnType<typeof buildChildActionTools>[number];
type ChildMessageEvent = {
  type: string;
  assistantMessageEvent?: {
    type: string;
    delta?: string;
  };
};
type ActionWarning = {
  actionName?: string;
  reason: 'unknown_action' | 'invalid_params' | 'raw_structured_fallback';
  message: string;
};

const CHART_TYPES = new Set(['bar', 'column', 'line', 'pie', 'ring', 'area', 'radar', 'scatter']);
const LINE_STYLES = new Set(['solid', 'dashed']);
const CODE_EDIT_OPERATIONS = new Set([
  'insert_after',
  'insert_before',
  'delete_lines',
  'replace_lines',
]);

function getAssistantTextDelta(event: ChildMessageEvent): string | null {
  if (event.type !== 'message_update') return null;
  const assistantEvent = event.assistantMessageEvent;
  if (!assistantEvent) return null;
  if (assistantEvent.type !== 'text_delta') return null;
  return assistantEvent.delta ?? '';
}

function abortChildError(...signals: Array<AbortSignal | undefined>): Error {
  const aborted = signals.find((signal) => signal?.aborted);
  if (aborted?.reason instanceof Error) return aborted.reason;
  return new DOMException(
    typeof aborted?.reason === 'string' ? aborted.reason : 'Operation aborted',
    'AbortError',
  );
}

function agentToolTimeout(signal: AbortSignal | undefined): AgentToolTimeoutError | undefined {
  return signal?.aborted && signal.reason instanceof AgentToolTimeoutError
    ? signal.reason
    : undefined;
}

/**
 * Omitted for a normal turn. `completed: false` means the call never produced a
 * result (tool timeout) and is not counted as an agent turn. `failed` marks a
 * provider error, timeout or exhausted run, whether or not partial output was kept.
 */
type AgentTurnOutcome = { completed: boolean; failed?: boolean };

function abnormalOutcome(outcome: AgentTurnOutcome): AgentTurnOutcome | undefined {
  return outcome.completed && !outcome.failed ? undefined : outcome;
}

async function emitTextDelta(opts: {
  content: string;
  messageId: string;
  send: SendEvent;
  appendText: (content: string) => void;
}): Promise<void> {
  const visibleDelta = sanitizeVisibleSpeech(opts.content);
  if (!visibleDelta) return;
  opts.appendText(visibleDelta);
  await opts.send({
    type: 'text_delta',
    data: { content: visibleDelta, messageId: opts.messageId },
  });
}

function isLikelyRawStructuredFallback(content: string): boolean {
  // Backstop only — the structured parser (finalizeParser) is the primary
  // defense. Delegate to the shared structural classifier rather than the old
  // brittle substring checks so brace-less JSON fragments are caught too.
  return looksLikeStructuredFragment(content);
}

function requireString(
  params: Record<string, unknown>,
  field: string,
  actionName: string,
): string | null {
  return typeof params[field] === 'string' && params[field].length > 0
    ? null
    : `${actionName} requires params.${field} string`;
}

function requireNumber(
  params: Record<string, unknown>,
  field: string,
  actionName: string,
): string | null {
  return typeof params[field] === 'number' ? null : `${actionName} requires params.${field} number`;
}

function optionalNumber(
  params: Record<string, unknown>,
  field: string,
  actionName: string,
): string | null {
  return params[field] !== undefined && typeof params[field] !== 'number'
    ? `${actionName} params.${field} must be a number`
    : null;
}

function optionalString(
  params: Record<string, unknown>,
  field: string,
  actionName: string,
): string | null {
  return params[field] !== undefined && typeof params[field] !== 'string'
    ? `${actionName} params.${field} must be a string`
    : null;
}

function validateOptionalElementId(
  params: Record<string, unknown>,
  actionName: string,
): string | null {
  return optionalString(params, 'elementId', actionName);
}

function validateRequiredPosition(
  params: Record<string, unknown>,
  actionName: string,
  fields: string[],
): string | null {
  for (const field of fields) {
    const error = requireNumber(params, field, actionName);
    if (error) return error;
  }
  return null;
}

function validateOptionalBox(
  params: Record<string, unknown>,
  actionName: string,
  fields: string[],
): string | null {
  for (const field of fields) {
    const error = optionalNumber(params, field, actionName);
    if (error) return error;
  }
  return null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isNumberMatrix(value: unknown): value is number[][] {
  return (
    Array.isArray(value) &&
    value.every((row) => Array.isArray(row) && row.every((item) => typeof item === 'number'))
  );
}

function isStringMatrix(value: unknown): value is string[][] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const columnCount = Array.isArray(value[0]) ? value[0].length : 0;
  return (
    columnCount > 0 &&
    value.every(
      (row) =>
        Array.isArray(row) &&
        row.length === columnCount &&
        row.every((item) => typeof item === 'string'),
    )
  );
}

function validateChartData(params: Record<string, unknown>): string | null {
  const data = params.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return 'wb_draw_chart requires params.data object';
  }
  const chartData = data as Record<string, unknown>;
  if (!isStringArray(chartData.labels)) {
    return 'wb_draw_chart params.data.labels must be a string array';
  }
  if (!isStringArray(chartData.legends)) {
    return 'wb_draw_chart params.data.legends must be a string array';
  }
  if (!isNumberMatrix(chartData.series)) {
    return 'wb_draw_chart params.data.series must be a number matrix';
  }
  return null;
}

function validateLinePoints(params: Record<string, unknown>): string | null {
  const points = params.points;
  if (points === undefined) return null;
  if (!Array.isArray(points) || points.length !== 2) {
    return 'wb_draw_line params.points must be a two-item marker tuple';
  }
  if (!points.every((marker) => marker === '' || marker === 'arrow')) {
    return 'wb_draw_line params.points markers must be "" or "arrow"';
  }
  return null;
}

function validateActionParams(action: ParsedAction): string | null {
  const params = action.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return 'params must be an object';
  }

  if (action.actionName === 'spotlight') {
    return (
      requireString(params, 'elementId', 'spotlight') ??
      optionalNumber(params, 'dimOpacity', 'spotlight')
    );
  }

  if (action.actionName === 'laser') {
    return requireString(params, 'elementId', 'laser') ?? optionalString(params, 'color', 'laser');
  }

  if (action.actionName === 'play_video') {
    return requireString(params, 'elementId', 'play_video');
  }

  if (
    action.actionName === 'wb_open' ||
    action.actionName === 'wb_close' ||
    action.actionName === 'wb_clear'
  ) {
    return null;
  }

  if (action.actionName === 'wb_delete') {
    return requireString(params, 'elementId', 'wb_delete');
  }

  if (action.actionName === 'wb_draw_text') {
    return (
      requireString(params, 'content', 'wb_draw_text') ??
      validateRequiredPosition(params, 'wb_draw_text', ['x', 'y']) ??
      validateOptionalBox(params, 'wb_draw_text', ['width', 'height', 'fontSize']) ??
      optionalString(params, 'color', 'wb_draw_text') ??
      validateOptionalElementId(params, 'wb_draw_text')
    );
  }

  if (action.actionName === 'wb_draw_shape') {
    return (
      legacyShapeCompatibilityError(params) ??
      validateRequiredPosition(params, 'wb_draw_shape', ['x', 'y', 'width', 'height']) ??
      optionalString(params, 'fillColor', 'wb_draw_shape') ??
      validateOptionalElementId(params, 'wb_draw_shape')
    );
  }

  if (action.actionName === 'wb_draw_chart') {
    return (
      (typeof params.chartType === 'string' && CHART_TYPES.has(params.chartType)
        ? null
        : 'wb_draw_chart requires params.chartType bar|column|line|pie|ring|area|radar|scatter') ??
      validateRequiredPosition(params, 'wb_draw_chart', ['x', 'y', 'width', 'height']) ??
      validateChartData(params) ??
      (params.themeColors !== undefined && !isStringArray(params.themeColors)
        ? 'wb_draw_chart params.themeColors must be a string array'
        : null) ??
      validateOptionalElementId(params, 'wb_draw_chart')
    );
  }

  if (action.actionName === 'wb_draw_latex') {
    return (
      requireString(params, 'latex', 'wb_draw_latex') ??
      validateRequiredPosition(params, 'wb_draw_latex', ['x', 'y']) ??
      validateOptionalBox(params, 'wb_draw_latex', ['width', 'height']) ??
      optionalString(params, 'color', 'wb_draw_latex') ??
      validateOptionalElementId(params, 'wb_draw_latex')
    );
  }

  if (action.actionName === 'wb_draw_table') {
    return (
      validateRequiredPosition(params, 'wb_draw_table', ['x', 'y', 'width', 'height']) ??
      (isStringMatrix(params.data)
        ? null
        : 'wb_draw_table requires a non-empty rectangular params.data string matrix') ??
      validateOptionalElementId(params, 'wb_draw_table')
    );
  }

  if (action.actionName === 'wb_draw_line') {
    return (
      validateRequiredPosition(params, 'wb_draw_line', ['startX', 'startY', 'endX', 'endY']) ??
      optionalString(params, 'color', 'wb_draw_line') ??
      optionalNumber(params, 'width', 'wb_draw_line') ??
      (params.style !== undefined &&
      (typeof params.style !== 'string' || !LINE_STYLES.has(params.style))
        ? 'wb_draw_line params.style must be solid or dashed'
        : null) ??
      validateLinePoints(params) ??
      validateOptionalElementId(params, 'wb_draw_line')
    );
  }

  if (action.actionName === 'wb_draw_code') {
    return (
      requireString(params, 'language', 'wb_draw_code') ??
      requireString(params, 'code', 'wb_draw_code') ??
      validateRequiredPosition(params, 'wb_draw_code', ['x', 'y']) ??
      validateOptionalBox(params, 'wb_draw_code', ['width', 'height']) ??
      optionalString(params, 'fileName', 'wb_draw_code') ??
      validateOptionalElementId(params, 'wb_draw_code')
    );
  }

  if (action.actionName === 'wb_edit_code') {
    const commonError =
      requireString(params, 'elementId', 'wb_edit_code') ??
      (typeof params.operation === 'string' && CODE_EDIT_OPERATIONS.has(params.operation)
        ? null
        : 'wb_edit_code requires params.operation insert_after|insert_before|delete_lines|replace_lines');
    if (commonError) return commonError;

    if (params.operation === 'insert_after' || params.operation === 'insert_before') {
      if (requireString(params, 'lineId', 'wb_edit_code')) {
        return `wb_edit_code ${params.operation} requires params.lineId string`;
      }
      return requireString(params, 'content', 'wb_edit_code')
        ? `wb_edit_code ${params.operation} requires params.content string`
        : null;
    }

    if (!isStringArray(params.lineIds) || params.lineIds.length === 0) {
      return `wb_edit_code ${String(params.operation)} requires non-empty params.lineIds string array`;
    }

    return params.operation === 'replace_lines' && requireString(params, 'content', 'wb_edit_code')
      ? 'wb_edit_code replace_lines requires params.content string'
      : null;
  }

  return null;
}

function findCurrentSlideElement(
  body: StatelessChatRequest,
  elementId: string,
): { type?: string } | null {
  const currentScene = body.storeState.currentSceneId
    ? body.storeState.scenes.find((scene) => scene.id === body.storeState.currentSceneId)
    : undefined;
  if (currentScene?.content.type !== 'slide') return null;
  return currentScene.content.canvas.elements.find((element) => element.id === elementId) ?? null;
}

async function executeParsedAction(
  action: ParsedAction,
  body: StatelessChatRequest,
  toolsByName: Map<string, ChildActionTool>,
  warn: (warning: ActionWarning) => void,
): Promise<void> {
  const tool = toolsByName.get(action.actionName);
  if (!tool) {
    warn({
      actionName: action.actionName,
      reason: 'unknown_action',
      message: `Action "${action.actionName}" is not available for this agent/scene.`,
    });
    return;
  }
  const validationError = validateActionParams(action);
  if (validationError) {
    warn({
      actionName: action.actionName,
      reason: 'invalid_params',
      message: validationError,
    });
    return;
  }
  if (action.actionName === 'play_video') {
    const elementId = action.params.elementId;
    const slideElement =
      typeof elementId === 'string' ? findCurrentSlideElement(body, elementId) : null;
    if (!slideElement) {
      warn({
        actionName: action.actionName,
        reason: 'invalid_params',
        message: `play_video params.elementId "${String(elementId)}" was not found on the current slide`,
      });
      return;
    }
    if (slideElement.type !== 'video') {
      warn({
        actionName: action.actionName,
        reason: 'invalid_params',
        message: `play_video params.elementId "${elementId}" must reference a video element, got ${slideElement.type ?? 'unknown'}`,
      });
      return;
    }
  }
  const result = await tool.execute(action.actionId, action.params);
  if (
    (action.actionName === 'wb_edit_code' ||
      action.actionName === 'wb_delete' ||
      action.actionName.startsWith('wb_draw_')) &&
    result &&
    typeof result === 'object' &&
    'details' in result &&
    (result.details as { skipped?: boolean } | undefined)?.skipped
  ) {
    const details = result.details as { skipped?: boolean; reason?: string } | undefined;
    const reportSkippedTarget =
      action.actionName === 'wb_edit_code' ||
      (action.actionName === 'wb_delete' && details?.reason === 'whiteboard_element_not_found') ||
      (action.actionName.startsWith('wb_draw_') &&
        details?.reason === 'whiteboard_element_id_conflict');
    if (!reportSkippedTarget) return;
    const content = 'content' in result && Array.isArray(result.content) ? result.content : [];
    const message = content.find((item): item is { type: 'text'; text: string } =>
      Boolean(
        item &&
        typeof item === 'object' &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string',
      ),
    )?.text;
    warn({
      actionName: action.actionName,
      reason: 'invalid_params',
      message: message ?? `${action.actionName} was skipped`,
    });
  }
}

async function processParseResult(opts: {
  result: ParseResult;
  messageId: string;
  send: SendEvent;
  toolsByName: Map<string, ChildActionTool>;
  body: StatelessChatRequest;
  appendText: (content: string) => void;
  warn: (warning: ActionWarning) => void;
  signal: AbortSignal;
}): Promise<void> {
  opts.signal.throwIfAborted();
  let emittedOrderedTextCount = 0;
  for (const entry of opts.result.ordered) {
    opts.signal.throwIfAborted();
    if (entry.type === 'text') {
      const content = opts.result.textChunks[entry.index];
      if (!content) continue;
      // Text here already came out of the structured parser (extracted from a
      // `"content"` field) or finalizeParser (which suppresses residue itself),
      // so it is trusted speech. Do NOT re-run the residue classifier over it —
      // legitimate speech that merely discusses JSON/brackets would be dropped.
      await emitTextDelta({
        content,
        messageId: opts.messageId,
        send: opts.send,
        appendText: opts.appendText,
      });
      emittedOrderedTextCount += 1;
      continue;
    }

    const action = opts.result.actions[entry.index];
    if (!action) continue;
    await executeParsedAction(action, opts.body, opts.toolsByName, opts.warn);
  }

  for (let i = emittedOrderedTextCount; i < opts.result.textChunks.length; i += 1) {
    opts.signal.throwIfAborted();
    const content = opts.result.textChunks[i];
    if (!content) continue;
    await emitTextDelta({
      content,
      messageId: opts.messageId,
      send: opts.send,
      appendText: opts.appendText,
    });
  }
}

type StudentWithheldReason = 'upcoming' | 'graded-quiz';

/**
 * Why a student may not be handed a read_scene packet: a page the lesson has
 * not reached, or the quiz the learner just submitted (its packet holds the
 * answer key, the learner's answers and score). Undefined when they may.
 */
export function studentWithheldEvidenceReason(
  body: StatelessChatRequest,
  metadata: DirectorSceneEvidenceMetadata,
): StudentWithheldReason | undefined {
  if (getCoursePageStatus(body, metadata.sceneId) === 'upcoming') return 'upcoming';
  const quizResults = body.storeState.quizResults;
  if (
    metadata.sceneType === 'quiz' &&
    quizResults?.sceneId === metadata.sceneId &&
    quizResults.results.length > 0
  ) {
    return 'graded-quiz';
  }
  return undefined;
}

function withheldStudentEvidenceNote(
  withheld: readonly DirectorSceneEvidenceMetadata[],
  reasonOf: (metadata: DirectorSceneEvidenceMetadata) => StudentWithheldReason | undefined,
  agentName: string,
): string {
  const titlesFor = (reason: StudentWithheldReason) =>
    withheld
      .filter((metadata) => reasonOf(metadata) === reason)
      .map((metadata) => `"${metadata.title ?? metadata.sceneId}"`)
      .join(', ');
  const upcoming = titlesFor('upcoming');
  const gradedQuiz = titlesFor('graded-quiz');
  const notes = [
    upcoming
      ? `Scene evidence for upcoming ${upcoming} was not given to ${agentName}, a student who has not been taught it yet.`
      : '',
    gradedQuiz
      ? `Scene evidence for the graded quiz ${gradedQuiz} (answer key, the learner's answers and score) was not given to ${agentName}, a student: a classmate speaks from their own understanding.`
      : '',
  ].filter(Boolean);
  return notes.length > 0
    ? `\n(${notes.join(' ')} It stays pending for the next teacher or teaching assistant you call.)`
    : '';
}

export function buildCallAgentTool(opts: {
  body: StatelessChatRequest;
  agentConfigs: AgentConfig[];
  send: SendEvent;
  languageModel: LanguageModel;
  supportsToolImages?: boolean;
  whiteboardPreview?: WhiteboardPreview;
  onToolEvent?: ToolEventObserver;
  onLifecycleEvent?: AgentLifecycleObserver;
  createRunId?: () => string;
  streamFnFactory?: PiStreamFnFactory;
  onAgentDone: (summary: AgentTurnSummary, outcome?: AgentTurnOutcome) => void;
  onActionDone: (record?: WhiteboardActionRecord) => void;
  thinkingConfig: ThinkingConfig;
  maxOutputTokens?: number;
  abortSignal: AbortSignal;
  getAgentResponses: () => AgentTurnSummary[];
  getWhiteboardLedger: () => WhiteboardActionRecord[];
  maxAgentTurns?: number;
  getAgentTurnCount?: () => number;
  maxActionsPerAgent?: number;
  enableWhiteboardTools: boolean;
  childRuntimeMode?: ChildRuntimeMode;
  enableNativeChildSpotlight?: boolean;
  nativeWebSearchConfig?: NativeWebSearchConfig;
  /** Reader and workspace resolved for this request's Native Children. */
  nativeWebFetch?: ClassroomFetchUrlOptions;
  nativeWhiteboardService?: WhiteboardRuntimeService;
  nativeWhiteboardStageId?: string;
  nativeWhiteboardLearnerKey?: string;
  requestStartManualVisibilityRevision?: number;
  requestStartCurrentScene?: RequestStartCurrentScene;
  isUserCued?: () => boolean;
  isSessionClosed?: () => boolean;
  castingMode?: PiCastingMode;
  childTurnStub?: PiChildTurnStub;
  onAgentTurnMeta?: (meta: ChildTurnMeta) => void;
  getStudentLastWord?: () => { agentId: string; agentName: string } | undefined;
  takeSceneEvidence?: (
    accept?: (metadata: DirectorSceneEvidenceMetadata) => boolean,
  ) => RuntimeEvidenceAttachment<DirectorSceneEvidenceMetadata[]> | undefined;
  peekSceneEvidence?: () => readonly DirectorSceneEvidenceMetadata[];
  // `metadata` is absent when only area state travels, so no element identity and
  // no Spotlight authorization can be derived from it.
  elementReferenceEvidence?: Readonly<{
    content: string;
    metadata?: Readonly<ElementReferenceEvidence>;
  }>;
}): AgentTool<typeof CallAgentParams> & { awaitAbortCleanup: true } {
  const legacy = opts.castingMode === 'legacy';
  const maxAgentTurns = opts.maxAgentTurns ?? Number.POSITIVE_INFINITY;
  const maxAgentAttempts = Number.isFinite(maxAgentTurns)
    ? Math.max(maxAgentTurns * 3, maxAgentTurns + 3)
    : Number.POSITIVE_INFINITY;
  const maxActionsPerAgent = opts.maxActionsPerAgent ?? Number.POSITIVE_INFINITY;
  const getAgentTurnCount = opts.getAgentTurnCount ?? (() => 0);
  const MAX_CONSECUTIVE_EMPTY_TURNS = 2;
  let consecutiveEmptyTurns = 0;
  let totalAgentAttempts = 0;
  const heard = new Set<string>();
  let whiteboardState: PiWhiteboardRuntimeState | undefined;
  const getLegacyWhiteboardState = () => {
    whiteboardState ??= createPiWhiteboardRuntimeState(opts.body);
    return whiteboardState;
  };
  return {
    name: 'call_agent',
    label: 'Call classroom agent',
    description: legacy
      ? `Ask one classroom agent to produce the next in-class response. Use this before giving your final director decision. Hard limit: at most ${maxAgentTurns} classroom agent turns in this server-side loop. Once the limit is reached, finish with cue_user or close_session.`
      : `Ask one classroom agent to produce the next in-class response. Use this before giving your final director decision. Hard limit: at most ${maxAgentTurns} classroom agent turns in this server-side loop; when the limit is reached right after a student spoke, the teacher or teaching assistant may take one more turn to respond to that student. Once the limit is reached, finish with cue_user or close_session.`,
    parameters: legacy ? LegacyCallAgentParams : CallAgentParams,
    executionMode: 'sequential',
    awaitAbortCleanup: true,
    execute: async (_toolCallId: string, params: CallAgentParams, signal?: AbortSignal) => {
      const parentAttempt = getAgentToolAttemptKey();
      if (totalAgentAttempts >= maxAgentAttempts) {
        return {
          content: [
            {
              type: 'text',
              text: `Reached the hard call_agent attempt cap (${maxAgentAttempts}). Finish with cue_user or close_session.`,
            },
          ],
          details: { skipped: true, reason: 'agent_attempt_cap', totalAgentAttempts },
        };
      }
      totalAgentAttempts += 1;

      if (opts.isSessionClosed?.()) {
        return {
          content: [
            {
              type: 'text',
              text: 'The classroom session is already closed. Finish the director loop without calling another agent.',
            },
          ],
          details: { skipped: true, reason: 'session_closed' },
        };
      }

      if (opts.isUserCued?.()) {
        return {
          content: [
            {
              type: 'text',
              text: 'The user has already been cued. Finish the director loop without calling another agent.',
            },
          ],
          details: { skipped: true, reason: 'user_already_cued' },
        };
      }

      const agent = opts.agentConfigs.find((candidate) => candidate.id === params.agentId);
      if (!agent) {
        const availableAgentIds = opts.agentConfigs.map((candidate) => candidate.id).join(', ');
        return {
          content: [
            {
              type: 'text',
              text: `Agent "${params.agentId}" is not available. Available agents: ${availableAgentIds || 'none'}.`,
            },
          ],
          details: {
            skipped: true,
            reason: 'invalid_agent_id',
            requestedAgentId: params.agentId,
            availableAgentIds: opts.agentConfigs.map((candidate) => candidate.id),
          },
        };
      }

      if (getAgentTurnCount() >= maxAgentTurns) {
        const studentLastWord =
          !legacy && getAgentTurnCount() === maxAgentTurns
            ? opts.getStudentLastWord?.()
            : undefined;
        const isStaff = agent.role === 'teacher' || agent.role === 'assistant';
        if (!studentLastWord || !isStaff) {
          return {
            content: [
              {
                type: 'text',
                text: studentLastWord
                  ? `Agent turn limit (${maxAgentTurns}) reached. The last line came from ${studentLastWord.agentName}, a student: only the teacher or teaching assistant may take one more turn to respond to it. Otherwise finish the director loop with cue_user or close_session.`
                  : `Agent turn limit (${maxAgentTurns}) reached. Finish the director loop with cue_user or close_session.`,
              },
            ],
            details: {
              skipped: true,
              reason: 'agent_turn_limit',
              maxAgentTurns,
              ...(studentLastWord ? { closingTurnOpenTo: ['teacher', 'assistant'] } : {}),
            },
          };
        }
      }

      if (consecutiveEmptyTurns >= MAX_CONSECUTIVE_EMPTY_TURNS) {
        return {
          content: [
            {
              type: 'text',
              text: `Classroom agents returned empty responses ${consecutiveEmptyTurns} times in a row. Stop calling agents and finish with cue_user or close_session.`,
            },
          ],
          details: { skipped: true, reason: 'consecutive_empty_turns', consecutiveEmptyTurns },
        };
      }

      // read_scene evidence remains pending/take-once. Selected-element evidence is
      // immutable request context and is attached to every valid child delegation,
      // including retries and handoffs after an earlier child failure.
      const castReason = normalizeCastReason(params.castReason);
      const firstTurn = !heard.has(agent.id) && !isAsideToLecture(opts.body);
      const addressed = firstTurn && opts.body.config.addressedAgentIds?.includes(agent.id);
      const openingLine =
        firstTurn &&
        opts.body.config.sessionType === 'discussion' &&
        opts.body.config.momentKind !== 'quiz-review' &&
        opts.body.config.triggerAgentId === agent.id &&
        !opts.body.messages.some((m) => m.role === 'assistant')
          ? opts.body.config.discussionTopic?.trim()
          : undefined;
      heard.add(agent.id);
      const withheldReason =
        agent.role === 'student'
          ? (metadata: DirectorSceneEvidenceMetadata) =>
              studentWithheldEvidenceReason(opts.body, metadata)
          : undefined;
      const isWithheldFromStudent = withheldReason
        ? (metadata: DirectorSceneEvidenceMetadata) => withheldReason(metadata) !== undefined
        : undefined;
      const sceneEvidence = opts.takeSceneEvidence?.(
        isWithheldFromStudent ? (metadata) => !isWithheldFromStudent(metadata) : undefined,
      );
      const withheldSceneEvidence = isWithheldFromStudent
        ? (opts.peekSceneEvidence?.() ?? []).filter(isWithheldFromStudent)
        : [];
      const withheldEvidenceNote = withheldReason
        ? withheldStudentEvidenceNote(withheldSceneEvidence, withheldReason, agent.name)
        : '';
      const elementReferenceEvidence = opts.elementReferenceEvidence;
      const capturedScene = opts.requestStartCurrentScene;
      const hasMatchingCurrentSceneEvidence = Boolean(
        capturedScene &&
        capturedScene.sceneType === 'slide' &&
        sceneEvidence?.metadata.some(
          (metadata) =>
            metadata.sceneId === capturedScene.sceneId && metadata.sceneType === 'slide',
        ),
      );
      const spotlightElementIds = hasMatchingCurrentSceneEvidence
        ? [...(capturedScene?.elementIds ?? [])]
        : [];
      if (
        capturedScene &&
        elementReferenceEvidence?.metadata?.kind === 'slide_element' &&
        elementReferenceEvidence.metadata.sceneId === capturedScene.sceneId &&
        !spotlightElementIds.includes(elementReferenceEvidence.metadata.elementId)
      ) {
        spotlightElementIds.push(elementReferenceEvidence.metadata.elementId);
      }

      const childAbort = new AbortController();
      const abortFromRequest = () => childAbort.abort(opts.abortSignal.reason);
      const abortFromTool = () => childAbort.abort(signal?.reason);
      if (opts.abortSignal.aborted) abortFromRequest();
      else opts.abortSignal.addEventListener('abort', abortFromRequest, { once: true });
      if (signal?.aborted) abortFromTool();
      else signal?.addEventListener('abort', abortFromTool, { once: true });
      const send = createAbortableSend(opts.send, childAbort.signal);
      try {
        childAbort.signal.throwIfAborted();
        const messageId = nanoid();
        let text = '';
        let actionCount = 0;
        let sawStructuredOutput = false;
        const whiteboardActions: WhiteboardActionRecord[] = [];
        const actionWarnings: ActionWarning[] = [];
        const warn = (warning: ActionWarning) => {
          if (
            actionWarnings.some(
              (existing) =>
                existing.reason === warning.reason &&
                existing.actionName === warning.actionName &&
                existing.message === warning.message,
            )
          ) {
            return;
          }
          actionWarnings.push(warning);
        };

        await send({
          type: 'agent_start',
          data: {
            messageId,
            agentId: agent.id,
            agentName: agent.name,
            agentAvatar: agent.avatar,
            agentColor: agent.color,
            ...(castReason ? { castReason } : {}),
          },
        });
        const startedAt = Date.now();
        const turnMeta = (visibleText: string, usage?: ChildTurnUsage): ChildTurnMeta => ({
          role: agent.role,
          ...(castReason ? { castReason } : {}),
          chars: Array.from(visibleText).length,
          durationMs: Date.now() - startedAt,
          ...(usage ? { usage } : {}),
        });

        if (opts.childTurnStub) {
          const stubText = await opts.childTurnStub({
            agentId: agent.id,
            agentName: agent.name,
            role: agent.role,
            instruction: params.instruction,
            ...(castReason ? { castReason } : {}),
            turnIndex: getAgentTurnCount(),
            evidenceSceneIds: sceneEvidence?.metadata.map((metadata) => metadata.sceneId) ?? [],
          });
          childAbort.signal.throwIfAborted();
          const finalText = sanitizeVisibleSpeech(stubText ?? '').trim();
          if (finalText) {
            await send({ type: 'text_delta', data: { content: finalText, messageId } });
          }
          consecutiveEmptyTurns = finalText ? 0 : consecutiveEmptyTurns + 1;
          await send({ type: 'agent_end', data: { messageId, agentId: agent.id } });
          opts.onAgentTurnMeta?.(turnMeta(finalText));
          opts.onAgentDone({
            agentId: agent.id,
            agentName: agent.name,
            contentPreview: finalText.slice(0, 300),
            actionCount: 0,
            whiteboardActions: [],
            actionWarnings: [],
          });
          return {
            content: [
              {
                type: 'text',
                text: `${agent.name}: ${finalText || '(no visible response)'}${withheldEvidenceNote}`,
              },
            ],
            details: {
              agentId: agent.id,
              agentName: agent.name,
              text: finalText,
              runtimeMode: 'stub',
              ...(castReason ? { castReason } : {}),
              ...(sceneEvidence ? { sceneEvidence: sceneEvidence.metadata } : {}),
              ...(withheldSceneEvidence.length ? { withheldSceneEvidence } : {}),
            },
          };
        }

        const childRuntimeMode = opts.childRuntimeMode ?? 'legacy';
        if (childRuntimeMode === 'native') {
          const isExplainer =
            agent.role === 'teacher' ||
            (agent.role === 'assistant' &&
              !opts.agentConfigs.some((candidate) => candidate.role === 'teacher'));
          const classroomSkills = isExplainer ? await listClassroomSkills() : [];
          const activatedSkills: string[] = [];
          const whiteboardObservation = createNativeWhiteboardObservation();
          const spotlightTargets = new Set(spotlightElementIds);
          const spotlightEnabled = Boolean(
            opts.enableNativeChildSpotlight &&
            agent.allowedActions.includes('spotlight') &&
            spotlightTargets.size > 0,
          );
          const nativeTools: AgentTool[] = [
            ...(classroomSkills.length
              ? [
                  createNativeSkillReadTool(classroomSkills, (skill) => {
                    if (!activatedSkills.includes(skill.name)) activatedSkills.push(skill.name);
                  }),
                ]
              : []),
            ...(spotlightEnabled
              ? [
                  buildNativeSpotlightTool({
                    agent,
                    messageId,
                    send,
                    authorizedElementIds: spotlightTargets,
                  }),
                ]
              : []),
            ...(opts.nativeWhiteboardService &&
            opts.nativeWhiteboardStageId &&
            opts.nativeWhiteboardLearnerKey
              ? buildNativeWhiteboardTools({
                  agent,
                  messageId,
                  send,
                  service: opts.nativeWhiteboardService,
                  stageId: opts.nativeWhiteboardStageId,
                  learnerKey: opts.nativeWhiteboardLearnerKey,
                  requestStartManualVisibilityRevision:
                    opts.requestStartManualVisibilityRevision ?? 0,
                  observation: whiteboardObservation,
                })
              : []),
          ];
          const webTools: AgentTool[] = [
            buildNativeWebSearchTool({ config: opts.nativeWebSearchConfig }),
          ];
          if (opts.nativeWebFetch) {
            const { buildFetchUrlTool } = await import('@/lib/server/agent-runtime/fetch-url');
            webTools.push(buildFetchUrlTool(opts.nativeWebFetch));
          }
          for (const tool of webTools) {
            nativeTools.push({
              ...tool,
              async execute(actionId, params, signal, onUpdate) {
                await send({
                  type: 'action',
                  data: {
                    actionId,
                    actionName: tool.name,
                    params: {},
                    agentId: agent.id,
                    messageId,
                  },
                });
                return tool.execute(actionId, params, signal, onUpdate);
              },
            });
          }
          const availableToolNames = nativeTools.map((tool) => tool.name);
          const sanitizeNativeDelta = createVisibleSpeechDeltaSanitizer();
          const nativeResult = await runNativeChild({
            toolObserver:
              opts.onToolEvent || opts.onLifecycleEvent
                ? {
                    identity: { actor: 'child', agentId: agent.id, messageId },
                    runId: opts.createRunId?.(),
                    createRunId: opts.createRunId,
                    parentAttempt,
                    onEvent: opts.onToolEvent,
                    onLifecycleEvent: opts.onLifecycleEvent,
                  }
                : undefined,
            streamFn: (opts.streamFnFactory ?? createCallLlmStreamFn)(
              {
                languageModel: opts.languageModel,
                source: 'pi-chat-native-child',
                supportsToolImages: opts.supportsToolImages,
                includeUserImages: opts.supportsToolImages === true,
                thinkingConfig: opts.thinkingConfig,
                maxOutputTokens: opts.maxOutputTokens,
                abortSignal: childAbort.signal,
              },
              agent,
            ),
            systemPrompt:
              buildNativeChildPrompt(
                opts.body,
                agent,
                opts.getAgentResponses(),
                availableToolNames,
                capturedScene,
              ) +
              '\n' +
              availableSkillsPromptBlock(classroomSkills),
            prompt: buildNativeChildTurnPrompt(
              params.instruction,
              agent.role,
              {
                scene: sceneEvidence?.content,
                element: elementReferenceEvidence?.content,
                spotlightElementIds,
              },
              { openingLine, addressed },
            ),
            tools: nativeTools,
            transformContext: availableToolNames.includes('wb_read')
              ? createChildTailStateTransform({
                  preview: opts.whiteboardPreview,
                  service: opts.nativeWhiteboardService,
                  stageId: opts.nativeWhiteboardStageId,
                  agentId: agent.id,
                  messageId,
                  observation: whiteboardObservation,
                })
              : undefined,
            allowedToolNames: new Set(availableToolNames),
            history: toHistoryMessages(opts.body.messages, 12, {
              viewerAgentId: agent.id,
              agents: opts.agentConfigs,
              learnerName: opts.body.userProfile?.nickname,
            }),
            abortSignal: childAbort.signal,
            onVisibleTextDelta: async (delta) => {
              const visibleDelta = sanitizeNativeDelta(delta);
              if (!visibleDelta) return '';
              await send({ type: 'text_delta', data: { content: visibleDelta, messageId } });
              return visibleDelta;
            },
            onDispatchedAction: () => {
              actionCount += 1;
              opts.onActionDone();
            },
          });
          const finalText = nativeResult.visibleOutput.trim();
          const toolTimeout = agentToolTimeout(signal);
          if (toolTimeout) {
            await opts.send({ type: 'agent_end', data: { messageId, agentId: agent.id } });
            opts.onAgentDone(
              {
                agentId: agent.id,
                agentName: agent.name,
                contentPreview: finalText.slice(0, 300),
                actionCount,
                whiteboardActions,
                actionWarnings: [],
              },
              { completed: false, failed: true },
            );
            throw toolTimeout;
          }
          if (nativeResult.status === 'cancelled' || opts.abortSignal.aborted || signal?.aborted) {
            throw abortChildError(opts.abortSignal, signal);
          }

          const formatted = formatChildResult({
            agentName: agent.name,
            text: finalText,
            actionCount,
            status: nativeResult.status,
            stopReason: nativeResult.stopReason,
          });
          await send({ type: 'agent_end', data: { messageId, agentId: agent.id } });
          childAbort.signal.throwIfAborted();
          consecutiveEmptyTurns =
            nativeResult.status === 'completed' && (finalText || actionCount > 0)
              ? 0
              : consecutiveEmptyTurns + 1;
          opts.onAgentTurnMeta?.(turnMeta(finalText));
          const nativeSummary = {
            agentId: agent.id,
            agentName: agent.name,
            contentPreview: finalText.slice(0, 300),
            actionCount,
            whiteboardActions,
            actionWarnings: [],
          };
          if (formatted.isError) opts.onAgentDone(nativeSummary, { completed: true, failed: true });
          else opts.onAgentDone(nativeSummary);

          return {
            content: [
              {
                type: 'text',
                text: formatted.text + withheldEvidenceNote,
              },
            ],
            details: {
              agentId: agent.id,
              agentName: agent.name,
              text: finalText,
              runtimeMode: childRuntimeMode,
              ...(castReason ? { castReason } : {}),
              availableToolNames,
              nativeChildRun: nativeResult,
              availableSkills: classroomSkills.map((skill) => skill.name),
              activatedSkills,
              ...(sceneEvidence ? { sceneEvidence: sceneEvidence.metadata } : {}),
              ...(withheldSceneEvidence.length ? { withheldSceneEvidence } : {}),
              ...(elementReferenceEvidence?.metadata
                ? {
                    elementReferenceEvidence: elementReferenceEvidence.metadata,
                  }
                : {}),
            },
            ...(formatted.isError ? { isError: true } : {}),
          };
        }

        const childTools = buildChildActionTools({
          body: opts.body,
          agent,
          messageId,
          send,
          abortSignal: childAbort.signal,
          onActionDone: (record) => {
            actionCount += 1;
            if (record) whiteboardActions.push(record);
            opts.onActionDone(record);
          },
          maxActionsPerAgent,
          enableWhiteboardTools: opts.enableWhiteboardTools,
          whiteboardState: getLegacyWhiteboardState(),
          ...(elementReferenceEvidence?.metadata?.kind === 'slide_element'
            ? { authorizedSpotlightElementIds: new Set(spotlightElementIds) }
            : {}),
        });
        const childToolsByName = new Map(childTools.map((tool) => [tool.name, tool]));

        const child = buildAgent({
          streamFn: (opts.streamFnFactory ?? createCallLlmStreamFn)(
            {
              languageModel: opts.languageModel,
              source: 'pi-chat-child',
              thinkingConfig: opts.thinkingConfig,
              maxOutputTokens: opts.maxOutputTokens,
              abortSignal: childAbort.signal,
            },
            agent,
          ),
          systemPrompt: buildChildPrompt(
            opts.body,
            agent,
            opts.getAgentResponses(),
            opts.getWhiteboardLedger(),
            childTools.map((tool) => tool.name),
          ),
          tools: [],
          allowedToolNames: new Set(),
          history: toHistoryMessages(opts.body.messages, 12, {
            viewerAgentId: agent.id,
            agents: opts.agentConfigs,
            learnerName: opts.body.userProfile?.nickname,
          }),
        });

        const abortChild = () => child.abort();
        childAbort.signal.addEventListener('abort', abortChild, { once: true });
        const parserState = createParserState();
        const unsubscribe = child.subscribe(async (event) => {
          const delta = getAssistantTextDelta(event);
          if (!delta) return;
          sawStructuredOutput = sawStructuredOutput || delta.includes('[');
          const result = parseStructuredChunk(delta, parserState);
          await processParseResult({
            result,
            signal: childAbort.signal,
            messageId,
            send,
            toolsByName: childToolsByName,
            body: opts.body,
            appendText: (content) => {
              text += content;
            },
            warn,
          });
        });

        let legacyAgentEnded = false;
        let legacySummaryRecorded = false;
        const finalizeLegacy = async (
          outcome: AgentTurnOutcome,
          finalText: string,
          eventSend: SendEvent,
        ): Promise<void> => {
          if (!legacyAgentEnded) {
            await eventSend({ type: 'agent_end', data: { messageId, agentId: agent.id } });
            legacyAgentEnded = true;
          }
          if (!legacySummaryRecorded) {
            legacySummaryRecorded = true;
            const summary = {
              agentId: agent.id,
              agentName: agent.name,
              contentPreview: finalText.slice(0, 300),
              actionCount,
              whiteboardActions,
              actionWarnings,
            };
            const abnormal = abnormalOutcome(outcome);
            if (abnormal) opts.onAgentDone(summary, abnormal);
            else opts.onAgentDone(summary);
          }
        };

        let childErrored = false;
        try {
          childAbort.signal.throwIfAborted();
          await child.prompt(
            buildChildTurnPrompt(
              params.instruction,
              agent.role,
              {
                scene: sceneEvidence?.content,
                element: elementReferenceEvidence?.content,
              },
              { openingLine, addressed },
            ),
          );
          await child.waitForIdle();
          childAbort.signal.throwIfAborted();
        } catch (error) {
          // Preserve the Legacy result lifecycle for failures; genuine
          // cancellation must not finalize or report the partial response as a
          // completed turn. A global tool timeout is finalized below.
          if (!agentToolTimeout(signal) && childAbort.signal.aborted) throw error;
          childErrored = true;
        } finally {
          unsubscribe();
          childAbort.signal.removeEventListener('abort', abortChild);
        }

        const toolTimeout = agentToolTimeout(signal);
        if (toolTimeout) {
          await finalizeLegacy({ completed: false, failed: true }, text.trim(), opts.send);
          throw toolTimeout;
        }

        // Classify the settled child run before the summary callback so the
        // Director sees the failure in the same, single onAgentDone call.
        const lastAssistant = child.state.messages.findLast(
          (message) => message.role === 'assistant',
        );
        const stopReason =
          lastAssistant?.role === 'assistant' ? lastAssistant.stopReason : undefined;
        childErrored ||=
          Boolean(child.state.errorMessage) || stopReason === 'error' || stopReason === 'aborted';
        const childStatus = childErrored
          ? 'failed'
          : stopReason === 'length'
            ? 'exhausted'
            : 'completed';

        let finalText = text.trim();
        try {
          childAbort.signal.throwIfAborted();
          await processParseResult({
            result: finalizeParser(parserState),
            signal: childAbort.signal,
            messageId,
            send,
            toolsByName: childToolsByName,
            body: opts.body,
            appendText: (content) => {
              text += content;
            },
            warn,
          });

          const emittedText = text.trim();
          const fallbackText = sawStructuredOutput
            ? ''
            : sanitizeVisibleSpeech(extractLastAssistantText(child.state.messages)).trim();
          // Only report genuine visible speech in the result. Two distinct sources need different trust levels:
          //   - `emittedText`: already streamed through processParseResult, where every
          //     chunk was structurally filtered (isLikelyRawStructuredFallback). It is
          //     trusted speech — re-running the residue classifier over the whole
          //     accumulated string would misjudge a real turn that merely *discusses*
          //     JSON/code/brackets as empty, so we do NOT re-classify it.
          //   - `fallbackText`: the raw last-assistant message, which bypassed the
          //     parser entirely, so it still needs the structural backstop.
          // This only classifies the already-drained result; the Director decides
          // whether another classroom response is useful.
          const safeFallback =
            fallbackText && !isLikelyRawStructuredFallback(fallbackText) ? fallbackText : '';
          finalText = emittedText || safeFallback;
          if (finalText && !emittedText) {
            await send({ type: 'text_delta', data: { content: finalText, messageId } });
          }
          const hasVisibleText = finalText.length > 0;
          consecutiveEmptyTurns = hasVisibleText || actionCount > 0 ? 0 : consecutiveEmptyTurns + 1;
          opts.onAgentTurnMeta?.(turnMeta(finalText, sumAssistantUsage(child.state?.messages)));
          await finalizeLegacy(
            { completed: true, failed: childStatus !== 'completed' },
            finalText,
            send,
          );
        } catch (error) {
          const timeoutDuringCleanup = agentToolTimeout(signal);
          if (!timeoutDuringCleanup) throw error;
          await finalizeLegacy({ completed: false, failed: true }, text.trim(), opts.send);
          throw timeoutDuringCleanup;
        }

        const formatted = formatChildResult({
          agentName: agent.name,
          text: finalText,
          actionCount,
          status: childStatus,
          stopReason: stopReason === 'length' ? 'output_token_limit' : undefined,
          rejectedDrawingActions: actionWarnings
            .filter(
              (warning) =>
                warning.reason === 'invalid_params' && warning.actionName?.startsWith('wb_draw_'),
            )
            .map((warning) => warning.message),
        });

        return {
          ...(formatted.isError ? { isError: true } : {}),
          content: [
            {
              type: 'text',
              text: formatted.text + withheldEvidenceNote,
            },
          ],
          details: {
            agentId: agent.id,
            agentName: agent.name,
            text: finalText,
            ...(castReason ? { castReason } : {}),
            actionWarnings,
            ...(sceneEvidence ? { sceneEvidence: sceneEvidence.metadata } : {}),
            ...(withheldSceneEvidence.length ? { withheldSceneEvidence } : {}),
            ...(elementReferenceEvidence?.metadata
              ? {
                  elementReferenceEvidence: elementReferenceEvidence.metadata,
                }
              : {}),
          },
        };
      } finally {
        opts.abortSignal.removeEventListener('abort', abortFromRequest);
        signal?.removeEventListener('abort', abortFromTool);
      }
    },
  };
}
