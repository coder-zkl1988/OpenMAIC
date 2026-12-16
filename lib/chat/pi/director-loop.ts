import {
  getPiCastingMode,
  getPiMaxActionsPerAgent,
  getPiMaxAgentTurns,
  isAsideToLecture,
} from './config';
import {
  buildCastingLog,
  sumAssistantUsage,
  type ChildTurnMeta,
  type CastingTerminal,
} from './casting-log';
import { PI_PROMPT_CACHE_OPTIONS } from './prompt-cache';
import { createLogger } from '@/lib/logger';
import type { PiCastingMode, PiChildTurnStub } from '@/lib/types/chat';
import type { WhiteboardPreview } from '@/lib/chat/pi/whiteboard-preview';
import { convertToLlm, type AgentTool } from '@earendil-works/pi-agent-core';
import type { LanguageModel } from 'ai';
import { buildAgent } from '@/lib/agent/runtime/build-agent';
import type { AgentLifecycleObserver, ToolEventObserver } from '@/lib/agent/runtime/tool-observer';
import { createCallLlmStreamFn } from '@/lib/agent/runtime/stream-fn';
import { providerActionRequired } from '@/lib/server/llm-error-response';
import type { AgentConfig } from '@/lib/orchestration/registry/types';
import type { AgentTurnSummary, WhiteboardActionRecord } from '@/lib/orchestration/types';
import type { StatelessChatRequest, StatelessEvent } from '@/lib/types/chat';
import type { ThinkingConfig } from '@/lib/types/provider';
import { buildDirectorPrompt, buildUserPrompt, toHistoryMessages } from './prompts';
import { createDirectorCompactionRuntime } from './director-compaction';
import { createDirectorTailStateTransform } from './director-tail-state';
import type { DirectorToolTraceEntry, PiStreamFnFactory, SendEvent } from './types';
import type { ChildRuntimeMode } from './child-runtime';
import { createAbortableSend } from './send';
import { buildCallAgentTool } from './tools/call-agent';
import { buildCloseSessionTool } from './tools/close-session';
import { buildCueUserTool } from './tools/cue-user';
import {
  buildReadSceneTool,
  type DirectorSceneEvidenceMetadata,
  type DirectorSceneEvidencePacket,
} from './tools/read-scene';
import type { NativeWebSearchConfig } from './tools/web-search';
import type { ClassroomFetchUrlOptions } from '@/lib/server/agent-runtime/fetch-url';
import type { WhiteboardRuntimeService } from '@/lib/whiteboard/runtime/store';
import type { ResolvedElementReference } from './element-reference';

const log = createLogger('PiDirector');
function formatSceneEvidenceForDelegation(evidence: DirectorSceneEvidencePacket[]): string {
  return evidence.map((packet) => packet.content).join('\n\n');
}

/** How a turn that ended on a student's line was closed (for casting metrics) */
function toSceneEvidenceMetadata(
  packet: DirectorSceneEvidencePacket,
): DirectorSceneEvidenceMetadata {
  return {
    sceneId: packet.details.sceneId,
    title: packet.details.title,
    sceneType: packet.details.sceneType,
    order: packet.details.order,
    revision: packet.details.revision,
    source: packet.details.source,
  };
}

type StudentLastWordEnd = 'cue_user' | 'close_session' | 'fallback_cue';

/**
 * The reminder the director gets once per turn when a student had the last
 * word: a student's wrong or open idea should be taken up by the teacher or
 * assistant, unless the student was asking the learner a question.
 */
function buildStudentLastWordNudge(
  studentName: string,
  tool: 'cue_user' | 'close_session',
  prompt?: string,
): string {
  return [
    `The last line of this turn came from ${studentName}, a student.`,
    `If it may be wrong or leaves something open, call the teacher or teaching assistant to take it up first, in their own way.`,
    tool === 'cue_user'
      ? `If ${studentName} was asking the learner a question, call cue_user again${prompt ? '' : ' with that question as its prompt'}.`
      : 'If the moment is really over, call close_session again.',
  ].join(' ');
}

export async function runPiDirectorLoop(opts: {
  body: StatelessChatRequest;
  elementReference?: ResolvedElementReference;
  /** Area state for the current Scene when it travels without a component reference. */
  interactiveStateNote?: string;
  agentConfigs: AgentConfig[];
  send: SendEvent;
  languageModel: LanguageModel;
  supportsToolImages?: boolean;
  whiteboardPreview?: WhiteboardPreview;
  onToolEvent?: ToolEventObserver;
  onLifecycleEvent?: AgentLifecycleObserver;
  createRunId?: () => string;
  streamFnFactory?: PiStreamFnFactory;
  thinkingConfig: ThinkingConfig;
  maxOutputTokens?: number;
  contextWindow?: number;
  abortSignal: AbortSignal;
  signal: AbortSignal;
  enableWhiteboardTools: boolean;
  childRuntimeMode?: ChildRuntimeMode;
  enableNativeChildSpotlight?: boolean;
  nativeWebSearchConfig?: NativeWebSearchConfig;
  nativeWebFetch?: ClassroomFetchUrlOptions;
  nativeWhiteboardService?: WhiteboardRuntimeService;
  nativeWhiteboardStageId?: string;
  nativeWhiteboardLearnerKey?: string;
  requestStartManualVisibilityRevision?: number;
  /** Per-request Native delegation budget; Legacy retains its existing policy. */
  maxNativeDelegations?: number;
  castingMode?: PiCastingMode;
  maxAgentTurns?: number;
  maxActionsPerAgent?: number;
  childTurnStub?: PiChildTurnStub;
}): Promise<void> {
  const signal = AbortSignal.any([opts.signal, opts.abortSignal]);
  if (signal.aborted) return;
  const send = createAbortableSend(opts.send, signal);
  const nativeDelegationBudget = opts.maxNativeDelegations ?? 8;
  if (!Number.isSafeInteger(nativeDelegationBudget) || nativeDelegationBudget < 1) {
    throw new Error('maxNativeDelegations must be a positive safe integer');
  }
  const castingMode = opts.castingMode ?? getPiCastingMode();
  const personaMechanics = castingMode === 'persona';
  let studentLastWordNudged = false;
  let studentLastWordEnd: StudentLastWordEnd | undefined;
  const asideToLecture = isAsideToLecture(opts.body);
  const maxAgentTurns = asideToLecture
    ? 1
    : (opts.maxAgentTurns ??
      (opts.childRuntimeMode === 'native'
        ? nativeDelegationBudget
        : getPiMaxAgentTurns(opts.body)));
  const maxActionsPerAgent = opts.maxActionsPerAgent ?? getPiMaxActionsPerAgent(opts.body);
  let terminal: CastingTerminal = 'none';
  let cuePrompt = false;
  let pendingTurnMeta: ChildTurnMeta | undefined;
  const childTurnMetas: Array<ChildTurnMeta | undefined> = [];
  let totalAgents = 0;
  let totalActions = 0;
  let agentHadContent = false;
  // A teacher/assistant call failed or stayed empty. It only widens cue_user and
  // drives a fixed client notice for an unclassified failure.
  let teachingAgentFailedOrEmpty = false;
  let userCued = false;
  let sessionClosed = false;
  let endReason: string | undefined;
  let directorToolCalls = 0;
  let rejectedTerminalCalls = 0;
  let lastRejectionAgentTurns = 0;
  let rejectionLimitReached = false;
  const pendingSceneEvidence = new Map<string, DirectorSceneEvidencePacket>();
  // Request-scoped read-only evidence. `metadata` exists only when a component was
  // referenced; area state alone carries content without any element identity.
  const elementReferenceEvidence =
    opts.elementReference || opts.interactiveStateNote
      ? Object.freeze({
          content: [opts.elementReference?.childEvidence, opts.interactiveStateNote]
            .filter(Boolean)
            .join('\n\n'),
          ...(opts.elementReference ? { metadata: opts.elementReference.evidence } : {}),
        })
      : undefined;
  const directorToolTrace: DirectorToolTraceEntry[] = [];
  const piAgentResponses: AgentTurnSummary[] = [];
  const piWhiteboardLedger: WhiteboardActionRecord[] = [];
  const requestStartCurrentScene = (() => {
    const sceneId = opts.body.storeState.currentSceneId;
    const scene = sceneId
      ? opts.body.storeState.scenes.find((candidate) => candidate.id === sceneId)
      : undefined;
    if (!scene) return undefined;
    const elementIds =
      scene.content.type === 'slide'
        ? scene.content.canvas.elements
            .map((element) => element.id)
            .filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
    return Object.freeze({
      sceneId: scene.id,
      sceneType: scene.content.type,
      elementIds: Object.freeze(elementIds),
    });
  })();
  const getAgentTurnCount = (): number => piAgentResponses.length;
  const isTeachingAgent = (agentId: string): boolean => {
    const role = opts.agentConfigs.find((candidate) => candidate.id === agentId)?.role;
    return role === 'teacher' || role === 'assistant';
  };
  const hasSubstance = (summary: AgentTurnSummary): boolean =>
    summary.contentPreview.trim().length > 0 || summary.actionCount > 0;
  const isTeachingSubstantiveTurn = (summary: AgentTurnSummary): boolean =>
    isTeachingAgent(summary.agentId) && hasSubstance(summary);
  const hasTeachingSubstantiveTurn = (): boolean =>
    piAgentResponses.some(isTeachingSubstantiveTurn);
  const hasVisibleAgentTurn = (): boolean =>
    piAgentResponses.some((summary) => summary.contentPreview.trim().length > 0);
  const hasAgentContent = (): boolean => piAgentResponses.some(hasSubstance);
  /** The student who spoke this loop's last visible line, if a student did (never in an aside) */
  const getStudentLastWord = (): AgentTurnSummary | undefined => {
    if (asideToLecture) return undefined;
    const lastVisible = piAgentResponses.findLast(
      (summary) => summary.contentPreview.trim().length > 0,
    );
    if (!lastVisible) return undefined;
    const agent = opts.agentConfigs.find((candidate) => candidate.id === lastVisible.agentId);
    return agent?.role === 'student' ? lastVisible : undefined;
  };
  const takeStudentLastWordNudge = (
    tool: 'cue_user' | 'close_session',
    prompt?: string,
  ): string | undefined => {
    if (!personaMechanics || teachingAgentFailedOrEmpty || studentLastWordNudged) return undefined;
    const student = getStudentLastWord();
    if (!student) return undefined;
    studentLastWordNudged = true;
    return buildStudentLastWordNudge(student.agentName, tool, prompt);
  };
  const cueUser = async (
    data: Extract<StatelessEvent, { type: 'cue_user' }>['data'],
    source: 'cue_user' | 'fallback_cue' = 'cue_user',
  ): Promise<boolean> => {
    if (userCued) return false;
    userCued = true;
    terminal = source;
    cuePrompt = Boolean(data.prompt);
    if (getStudentLastWord()) studentLastWordEnd = source;
    await send({ type: 'cue_user', data });
    return true;
  };
  const closeSession = async (data: { endReason?: string }): Promise<boolean> => {
    if (sessionClosed || userCued) return false;
    sessionClosed = true;
    terminal = 'close_session';
    endReason = data.endReason;
    if (getStudentLastWord()) studentLastWordEnd = 'close_session';
    return true;
  };

  let directorError: unknown;
  let childProviderError: unknown;
  const factory = opts.streamFnFactory ?? createCallLlmStreamFn;
  const streamFn = factory({
    languageModel: opts.languageModel,
    maxOutputTokens: opts.maxOutputTokens,
    thinkingConfig: opts.thinkingConfig,
    source: 'pi-chat-director',
    ...PI_PROMPT_CACHE_OPTIONS,
    includeUserImages: opts.childRuntimeMode === 'native' && opts.supportsToolImages === true,
    abortSignal: signal,
    onError: (error) => {
      directorError = providerActionRequired(error) ? error : undefined;
    },
  });
  const compactionRuntime = createDirectorCompactionRuntime({
    streamFn,
    contextWindow: opts.contextWindow,
    maxOutputTokens: opts.maxOutputTokens,
  });

  const tools: AgentTool[] = [
    buildReadSceneTool({
      body: opts.body,
      onEvidence: (evidence) => {
        pendingSceneEvidence.set(evidence.details.sceneId, evidence);
      },
    }),
    buildCallAgentTool({
      body: opts.body,
      agentConfigs: opts.agentConfigs,
      send,
      languageModel: opts.languageModel,
      supportsToolImages: opts.supportsToolImages,
      whiteboardPreview: opts.whiteboardPreview,
      onToolEvent: opts.onToolEvent,
      onLifecycleEvent: opts.onLifecycleEvent,
      createRunId: opts.createRunId,
      streamFnFactory: (options, agent) =>
        factory(
          {
            ...options,
            ...PI_PROMPT_CACHE_OPTIONS,
            onError: (error) => {
              if (providerActionRequired(error)) childProviderError ??= error;
            },
          },
          agent,
        ),
      maxAgentTurns,
      maxActionsPerAgent,
      getAgentTurnCount,
      getStudentLastWord,
      castingMode,
      childTurnStub: opts.childTurnStub,
      onAgentTurnMeta: (meta) => {
        pendingTurnMeta = meta;
      },
      onAgentDone: (summary, outcome) => {
        childTurnMetas.push(pendingTurnMeta);
        pendingTurnMeta = undefined;
        if (outcome?.completed !== false) totalAgents += 1;
        if (summary.contentPreview || summary.actionCount > 0) agentHadContent = true;
        if (isTeachingAgent(summary.agentId) && (outcome?.failed || !hasSubstance(summary))) {
          teachingAgentFailedOrEmpty = true;
        }
        piAgentResponses.push(summary);
      },
      onActionDone: (record) => {
        totalActions += 1;
        if (record) piWhiteboardLedger.push(record);
      },
      thinkingConfig: opts.thinkingConfig,
      maxOutputTokens: opts.maxOutputTokens,
      abortSignal: signal,
      getAgentResponses: () => [
        ...(opts.body.directorState?.agentResponses ?? []),
        ...piAgentResponses,
      ],
      // storeState is already the request-start whiteboard snapshot, so replay
      // only mutations produced during this request in child-agent prompts.
      getWhiteboardLedger: () => piWhiteboardLedger,
      enableWhiteboardTools: opts.enableWhiteboardTools,
      childRuntimeMode: opts.childRuntimeMode ?? 'legacy',
      enableNativeChildSpotlight: opts.enableNativeChildSpotlight === true,
      nativeWebSearchConfig: opts.nativeWebSearchConfig,
      nativeWebFetch: opts.nativeWebFetch,
      nativeWhiteboardService: opts.nativeWhiteboardService,
      nativeWhiteboardStageId: opts.nativeWhiteboardStageId,
      nativeWhiteboardLearnerKey: opts.nativeWhiteboardLearnerKey,
      requestStartManualVisibilityRevision: opts.requestStartManualVisibilityRevision ?? 0,
      requestStartCurrentScene,
      isUserCued: () => userCued,
      isSessionClosed: () => sessionClosed,
      takeSceneEvidence: (accept) => {
        const packets = [...pendingSceneEvidence.values()].filter(
          (packet) => !accept || accept(toSceneEvidenceMetadata(packet)),
        );
        if (packets.length === 0) return undefined;
        for (const packet of packets) pendingSceneEvidence.delete(packet.details.sceneId);
        return {
          content: formatSceneEvidenceForDelegation(packets),
          metadata: packets.map(toSceneEvidenceMetadata),
        };
      },
      peekSceneEvidence: () => [...pendingSceneEvidence.values()].map(toSceneEvidenceMetadata),
      elementReferenceEvidence,
    }),
    ...(opts.body.config.asideToLecture
      ? []
      : [
          buildCloseSessionTool({
            closeSession,
            canCloseSession: hasVisibleAgentTurn,
            takeLastWordNudge: () => takeStudentLastWordNudge('close_session'),
            isUserCued: () => userCued,
          }),
        ]),
    buildCueUserTool({
      cueUser,
      getLastAgentId: () => piAgentResponses.at(-1)?.agentId,
      // After a failed or empty teaching call the Director may hand the turn
      // back instead of re-calling an agent only to satisfy this check.
      canCueUser: (prompt) =>
        (opts.body.config.asideToLecture ? hasVisibleAgentTurn() : hasTeachingSubstantiveTurn()) ||
        teachingAgentFailedOrEmpty ||
        (personaMechanics && prompt !== undefined && Boolean(getStudentLastWord())),
      takeLastWordNudge: (prompt) => takeStudentLastWordNudge('cue_user', prompt),
      cueUserSkipReason: 'no_substantive_teaching_turn',
      isSessionClosed: () => sessionClosed,
    }),
  ];

  const director = buildAgent({
    streamFn,
    toolObserver:
      opts.onToolEvent || opts.onLifecycleEvent
        ? {
            identity: { actor: 'director' },
            runId: opts.createRunId?.(),
            createRunId: opts.createRunId,
            onEvent: opts.onToolEvent,
            onLifecycleEvent: opts.onLifecycleEvent,
          }
        : undefined,
    systemPrompt: buildDirectorPrompt(
      opts.body,
      opts.agentConfigs,
      opts.childRuntimeMode === 'native',
      Boolean(opts.nativeWhiteboardService),
      opts.childRuntimeMode === 'native' && opts.nativeWebFetch
        ? { searchConfigured: Boolean(opts.nativeWebSearchConfig) }
        : undefined,
      { maxAgentTurns, castingMode },
    ),
    tools,
    allowedToolNames: new Set(tools.map((tool) => tool.name)),
    history: toHistoryMessages(opts.body.messages, null, { agents: opts.agentConfigs }),
    transformContext:
      opts.childRuntimeMode === 'native'
        ? createDirectorTailStateTransform({
            preview: opts.whiteboardPreview,
            body: opts.body,
            service: opts.nativeWhiteboardService,
            stageId: opts.nativeWhiteboardStageId,
            getAgentResponses: () => [
              ...(opts.body.directorState?.agentResponses ?? []),
              ...piAgentResponses,
            ],
            compaction: compactionRuntime,
          })
        : (messages, signal) => compactionRuntime.transformContext(messages, signal),
    convertToLlm,
    afterToolCall: async (context) => {
      directorToolCalls += 1;
      const evidenceStatus =
        context.toolCall.name === 'read_scene'
          ? (context.result.details as { status?: string } | undefined)?.status
          : undefined;
      const evidenceError = evidenceStatus !== undefined && evidenceStatus !== 'ok';
      const isError = context.isError || evidenceError;
      const resultPreview = context.result.content
        .map((content) => (content.type === 'text' ? content.text : '[image]'))
        .join('\n')
        .slice(0, 800);
      directorToolTrace.push({
        sequence: directorToolCalls,
        toolCallId: context.toolCall.id,
        toolName: context.toolCall.name,
        args: context.args,
        isError,
        resultPreview,
        details: context.result.details,
      });
      const details = context.result.details as { skipped?: boolean; reason?: string } | undefined;
      if (
        ((context.toolCall.name === 'cue_user' &&
          details?.reason === 'no_substantive_teaching_turn') ||
          (context.toolCall.name === 'close_session' &&
            details?.reason === 'no_visible_agent_turn')) &&
        details.skipped === true
      ) {
        rejectedTerminalCalls =
          lastRejectionAgentTurns === piAgentResponses.length ? rejectedTerminalCalls + 1 : 1;
        lastRejectionAgentTurns = piAgentResponses.length;
        if (rejectedTerminalCalls >= 3) rejectionLimitReached = true;
      }
      // Count completed attempts, including successful delegations. A successful
      // child must not allow a Director to repeat the same request indefinitely.
      // call_agent already refuses later calls in this batch after cue_user.
      if (
        ((opts.childRuntimeMode === 'native' &&
          piAgentResponses.length >= nativeDelegationBudget) ||
          piAgentResponses.length > maxAgentTurns ||
          (piAgentResponses.length === maxAgentTurns &&
            (castingMode === 'legacy' || !getStudentLastWord())) ||
          (details?.skipped &&
            ['consecutive_empty_turns', 'agent_attempt_cap', 'agent_turn_limit'].includes(
              details.reason ?? '',
            ))) &&
        !sessionClosed &&
        !userCued &&
        childProviderError === undefined
      ) {
        endReason = 'delegation_limit';
        await cueUser({ fromAgentId: piAgentResponses.at(-1)?.agentId });
      }
      // Pi terminates only when every result in the batch requests it. Keep the
      // flag set for later tools/batches once repeated rejection exhausts recovery.
      const terminate =
        sessionClosed || userCued || childProviderError !== undefined || rejectionLimitReached;
      if (!terminate && !evidenceError) return undefined;
      return {
        ...(terminate ? { terminate: true } : {}),
        ...(evidenceError ? { isError: true } : {}),
      };
    },
  });

  const abortDirector = () => director.abort();
  signal.addEventListener('abort', abortDirector, { once: true });
  try {
    signal.throwIfAborted();
    const directorEvidence = [opts.elementReference?.directorSummary, opts.interactiveStateNote]
      .filter(Boolean)
      .join('\n');
    await director.prompt(
      buildUserPrompt(opts.body, directorEvidence || undefined, opts.agentConfigs),
    );
    await director.waitForIdle();
    if (signal.aborted) return;

    // Pi settles provider failures in state rather than rejecting prompt(). Let
    // the route log and stream the actual reason instead of emitting a normal done.
    if (director.state.errorMessage) throw directorError ?? new Error(director.state.errorMessage);
    if (childProviderError !== undefined) throw childProviderError;

    if (!sessionClosed && !userCued && hasAgentContent()) {
      await cueUser({ fromAgentId: piAgentResponses.at(-1)?.agentId }, 'fallback_cue');
    }

    log.info(
      `pi.casting ${JSON.stringify(
        buildCastingLog({
          castingMode,
          body: opts.body,
          agents: opts.agentConfigs,
          turns: piAgentResponses.map((summary, index) => ({
            summary,
            meta: childTurnMetas[index],
          })),
          terminal,
          cuePrompt,
          endReason,
          studentLastWordNudged,
          studentLastWordEnd,
          studentLastWordAgentId: getStudentLastWord()?.agentId,
          toolTrace: directorToolTrace,
          directorUsage: sumAssistantUsage(director.state?.messages),
        }),
      )}`,
    );

    await send({
      type: 'done',
      data: {
        totalActions,
        totalAgents,
        agentHadContent,
        teachingAgentFailedOrEmpty,
        cueUserReceived: userCued,
        sessionClosed,
        endReason,
        directorCompaction: compactionRuntime.getTrace(),
        directorToolTrace,
        directorState: {
          turnCount: getAgentTurnCount(),
          agentResponses: [...(opts.body.directorState?.agentResponses ?? []), ...piAgentResponses],
          // Return only this turn's whiteboard mutations. The cross-turn board
          // state is carried by storeState's request-start snapshot, and Pi child
          // prompts replay only the current-turn ledger (see getWhiteboardLedger
          // above), so persisting the historical ledger just inflated session
          // state and follow-up payloads without being read back.
          whiteboardLedger: piWhiteboardLedger,
        },
      },
    });
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', abortDirector);
    compactionRuntime.dispose();
  }
}
