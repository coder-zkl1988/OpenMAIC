import {
  CLASS_MEMORY_ENTRY_KINDS,
  DISCUSSION_MOMENT_KINDS,
  LEARNER_STANCES,
  PI_REQUEST_BOUNDS,
  type AgentStateNote,
  type ClassMemory,
  type ClassMemoryEntry,
  type ClassMemoryLearner,
  type ClassMemoryPoint,
  type ClassMemoryTally,
  type ClassMomentOutcome,
  type ClassPresence,
  type ClassPresenceAgent,
  type LectureProgress,
  type StatelessChatRequest,
} from '@/lib/types/chat';
import type { DiscussionOutcome } from '@/lib/playback/types';
import { supportedLocales } from '@/lib/i18n/locales';

const DISCUSSION_OUTCOMES: readonly DiscussionOutcome[] = [
  'joined',
  'skipped',
  'auto_skipped',
  'not_shown',
];
const SUPPORTED_LOCALE_CODES: readonly string[] = supportedLocales.map((locale) => locale.code);

type Bag = Record<string, unknown>;

function isBag(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Trimmed text cut to `maxChars` code points; undefined when not a non-empty string */
function boundedText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : text;
}

/** JSON with object keys sorted, so a client's key order never reads as a change */
function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) =>
    isBag(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

function textLength(value: string | undefined): number {
  return value ? Array.from(value).length : 0;
}

function isBoundedId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= PI_REQUEST_BOUNDS.idMaxChars &&
    value === value.trim()
  );
}

/** A non-negative integer, clamped to `max`; undefined otherwise */
function boundedCount(value: unknown, max: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, max)
    : undefined;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/** Scene ids and discussion-action ids of this request's stage snapshot */
function indexStageSnapshot(storeState: unknown): {
  sceneIds: Set<string>;
  discussionActionIds: Set<string>;
} {
  const sceneIds = new Set<string>();
  const discussionActionIds = new Set<string>();
  const scenes = isBag(storeState) && Array.isArray(storeState.scenes) ? storeState.scenes : [];
  for (const scene of scenes) {
    if (!isBag(scene)) continue;
    if (typeof scene.id === 'string') sceneIds.add(scene.id);
    if (!Array.isArray(scene.actions)) continue;
    for (const action of scene.actions) {
      if (isBag(action) && action.type === 'discussion' && typeof action.id === 'string') {
        discussionActionIds.add(action.id);
      }
    }
  }
  return { sceneIds, discussionActionIds };
}

/** Ids of the class on this request's stage snapshot: generated members and stage agentIds */
function stageRosterIds(storeState: unknown): Set<string> {
  const ids = new Set<string>();
  const stage = isBag(storeState) && isBag(storeState.stage) ? storeState.stage : undefined;
  if (!stage) return ids;
  for (const member of Array.isArray(stage.generatedAgentConfigs)
    ? stage.generatedAgentConfigs
    : []) {
    if (isBag(member) && isBoundedId(member.id)) ids.add(member.id);
  }
  for (const id of Array.isArray(stage.agentIds) ? stage.agentIds : []) {
    if (isBoundedId(id)) ids.add(id);
  }
  return ids;
}

/**
 * Enforce PI_REQUEST_BOUNDS on the optional persona and classroom context of
 * a Pi request, in place: text is trimmed and cut to length, ids must resolve
 * to this request's agents and stage, and anything malformed is dropped.
 * Returns the paths it changed, for one log line.
 */
export function boundClassroomContext(body: StatelessChatRequest): string[] {
  const adjusted: string[] = [];
  const config = body.config as StatelessChatRequest['config'] & Bag;
  const agentIds = new Set(config.agentIds);
  const stage = indexStageSnapshot(body.storeState);

  // Personas arrive as data and may be pasted, shared or very long
  if (Array.isArray(config.agentConfigs)) {
    config.agentConfigs.forEach((agent, index) => {
      if (!isBag(agent) || typeof agent.persona !== 'string') return;
      const persona = Array.from(agent.persona);
      if (persona.length <= PI_REQUEST_BOUNDS.personaMaxChars) return;
      agent.persona = persona.slice(0, PI_REQUEST_BOUNDS.personaMaxChars).join('');
      adjusted.push(`config.agentConfigs[${index}].persona`);
    });
  }

  const textFields = [
    ['discussionTopic', PI_REQUEST_BOUNDS.discussionTopicMaxChars],
    ['discussionPrompt', PI_REQUEST_BOUNDS.discussionPromptMaxChars],
  ] as const;
  for (const [field, maxChars] of textFields) {
    if (config[field] === undefined) continue;
    const text = boundedText(config[field], maxChars);
    if (text !== config[field]) adjusted.push(`config.${field}`);
    if (text === undefined) delete config[field];
    else config[field] = text;
  }

  if (
    config.triggerAgentId !== undefined &&
    !(typeof config.triggerAgentId === 'string' && agentIds.has(config.triggerAgentId))
  ) {
    delete config.triggerAgentId;
    adjusted.push('config.triggerAgentId');
  }

  if (
    config.momentKind !== undefined &&
    !(config.sessionType === 'discussion' && isOneOf(config.momentKind, DISCUSSION_MOMENT_KINDS))
  ) {
    delete config.momentKind;
    adjusted.push('config.momentKind');
  }

  if (
    config.learnerStance !== undefined &&
    !(config.momentKind === 'ask-learner' && isOneOf(config.learnerStance, LEARNER_STANCES))
  ) {
    delete config.learnerStance;
    adjusted.push('config.learnerStance');
  }

  if (config.addressedAgentIds !== undefined) {
    const raw: unknown[] = Array.isArray(config.addressedAgentIds) ? config.addressedAgentIds : [];
    const addressed = [
      ...new Set(raw.filter((id): id is string => typeof id === 'string' && agentIds.has(id))),
    ].slice(0, PI_REQUEST_BOUNDS.addressedAgentIdsMax);
    if (addressed.length !== raw.length || !Array.isArray(config.addressedAgentIds)) {
      adjusted.push('config.addressedAgentIds');
    }
    if (addressed.length > 0) config.addressedAgentIds = addressed;
    else delete config.addressedAgentIds;
  }

  if (
    config.teacherMayCallOnLearner !== undefined &&
    typeof config.teacherMayCallOnLearner !== 'boolean'
  ) {
    delete config.teacherMayCallOnLearner;
    adjusted.push('config.teacherMayCallOnLearner');
  }

  if (config.classPresence !== undefined) {
    const presence = boundClassPresence(config.classPresence, agentIds, stage);
    if (canonicalJson(presence) !== canonicalJson(config.classPresence)) {
      adjusted.push('config.classPresence');
    }
    if (presence) config.classPresence = presence;
    else delete config.classPresence;
  }

  if (config.classMemory !== undefined) {
    // An aside requests only the one asked on the side, but its memory may still name the
    // rest of the class (what the teacher or a classmate said earlier)
    const memoryAgentIds =
      config.asideToLecture === true
        ? new Set([...agentIds, ...stageRosterIds(body.storeState)])
        : agentIds;
    const memory = boundClassMemory(config.classMemory, memoryAgentIds, stage.sceneIds);
    if (canonicalJson(memory) !== canonicalJson(config.classMemory)) {
      adjusted.push('config.classMemory');
    }
    if (memory) config.classMemory = memory;
    else delete config.classMemory;
  }

  const storeState = body.storeState as StatelessChatRequest['storeState'] & Bag;
  if (storeState.lectureProgress !== undefined) {
    const progress = boundLectureProgress(storeState.lectureProgress, stage.sceneIds);
    if (canonicalJson(progress) !== canonicalJson(storeState.lectureProgress)) {
      adjusted.push('storeState.lectureProgress');
    }
    if (progress) storeState.lectureProgress = progress;
    else delete storeState.lectureProgress;
  }

  if (body.uiLocale !== undefined && !isOneOf(body.uiLocale, SUPPORTED_LOCALE_CODES)) {
    delete body.uiLocale;
    adjusted.push('uiLocale');
  }

  return adjusted;
}

function boundClassPresence(
  value: unknown,
  agentIds: ReadonlySet<string>,
  stage: { sceneIds: ReadonlySet<string>; discussionActionIds: ReadonlySet<string> },
): ClassPresence | undefined {
  if (!isBag(value)) return undefined;

  const agents: ClassPresenceAgent[] = [];
  const seenAgents = new Set<string>();
  for (const entry of Array.isArray(value.agents) ? value.agents : []) {
    if (!isBag(entry) || typeof entry.agentId !== 'string') continue;
    if (!agentIds.has(entry.agentId) || seenAgents.has(entry.agentId)) continue;
    const turns = boundedCount(entry.turns, PI_REQUEST_BOUNDS.presenceCountMax);
    if (turns === undefined) continue;
    seenAgents.add(entry.agentId);
    const learnerTurnsSince = boundedCount(
      entry.learnerTurnsSince,
      PI_REQUEST_BOUNDS.presenceCountMax,
    );
    agents.push({
      agentId: entry.agentId,
      turns,
      ...(isBoundedId(entry.lastSceneId) && stage.sceneIds.has(entry.lastSceneId)
        ? { lastSceneId: entry.lastSceneId }
        : {}),
      ...(learnerTurnsSince === undefined ? {} : { learnerTurnsSince }),
    });
  }

  // A replayed moment keeps only its latest outcome, at its latest position
  const latestOutcome = new Map<string, ClassMomentOutcome>();
  for (const entry of Array.isArray(value.moments) ? value.moments : []) {
    if (!isBag(entry) || !isBoundedId(entry.actionId)) continue;
    if (!stage.discussionActionIds.has(entry.actionId)) continue;
    if (!isOneOf(entry.outcome, DISCUSSION_OUTCOMES)) continue;
    latestOutcome.delete(entry.actionId);
    latestOutcome.set(entry.actionId, { actionId: entry.actionId, outcome: entry.outcome });
  }
  const moments = [...latestOutcome.values()].slice(-PI_REQUEST_BOUNDS.presenceMomentsMax);

  if (agents.length === 0 && moments.length === 0) return undefined;
  return { agents, ...(moments.length > 0 ? { moments } : {}) };
}

function boundClassMemory(
  value: unknown,
  agentIds: ReadonlySet<string>,
  sceneIds: ReadonlySet<string>,
): ClassMemory | undefined {
  if (!isBag(value)) return undefined;

  const entries: ClassMemoryEntry[] = [];
  for (const raw of Array.isArray(value.entries) ? value.entries : []) {
    if (!isBag(raw) || !isOneOf(raw.kind, CLASS_MEMORY_ENTRY_KINDS)) continue;
    const points: ClassMemoryPoint[] = [];
    for (const point of Array.isArray(raw.points) ? raw.points : []) {
      if (points.length >= PI_REQUEST_BOUNDS.memoryPointsPerEntryMax) break;
      if (!isBag(point) || typeof point.agentId !== 'string' || !agentIds.has(point.agentId)) {
        continue;
      }
      const gist = boundedText(point.gist, PI_REQUEST_BOUNDS.memoryGistMaxChars);
      if (gist) points.push({ agentId: point.agentId, gist });
    }
    const learnerQuestion = boundedText(
      raw.learnerQuestion,
      PI_REQUEST_BOUNDS.memoryLearnerQuestionMaxChars,
    );
    if (points.length === 0 && !learnerQuestion) continue;
    entries.push({
      kind: raw.kind,
      ...(isBoundedId(raw.sceneId) && sceneIds.has(raw.sceneId) ? { sceneId: raw.sceneId } : {}),
      ...(learnerQuestion ? { learnerQuestion } : {}),
      points,
      ...(typeof raw.unresolved === 'boolean' ? { unresolved: raw.unresolved } : {}),
    });
  }
  // The newest entries are the ones worth keeping
  entries.splice(0, Math.max(0, entries.length - PI_REQUEST_BOUNDS.memoryEntriesMax));

  const olderTallies: ClassMemoryTally[] = [];
  for (const raw of Array.isArray(value.olderTallies) ? value.olderTallies : []) {
    if (!isBag(raw) || typeof raw.agentId !== 'string' || !agentIds.has(raw.agentId)) continue;
    if (olderTallies.some((tally) => tally.agentId === raw.agentId)) continue;
    const turns = boundedCount(raw.turns, PI_REQUEST_BOUNDS.presenceCountMax);
    if (turns !== undefined && turns > 0) olderTallies.push({ agentId: raw.agentId, turns });
  }

  const boundedList = (list: unknown, maxItems: number, maxChars: number): string[] =>
    (Array.isArray(list) ? list : [])
      .map((item) => boundedText(item, maxChars))
      .filter((item): item is string => Boolean(item))
      .slice(0, maxItems);
  const rawLearner = isBag(value.learner) ? value.learner : {};
  const missedConcepts = boundedList(
    rawLearner.missedConcepts,
    PI_REQUEST_BOUNDS.memoryMissedConceptsMax,
    PI_REQUEST_BOUNDS.memoryMissedConceptMaxChars,
  );
  const repeatedQuestions = boundedList(
    rawLearner.repeatedQuestions,
    PI_REQUEST_BOUNDS.memoryRepeatedQuestionsMax,
    PI_REQUEST_BOUNDS.memoryRepeatedQuestionMaxChars,
  );

  const agentNotes: AgentStateNote[] = [];
  for (const raw of Array.isArray(value.agentNotes) ? value.agentNotes : []) {
    if (!isBag(raw) || typeof raw.agentId !== 'string' || !agentIds.has(raw.agentId)) continue;
    if (agentNotes.some((note) => note.agentId === raw.agentId)) continue;
    const note = boundedText(raw.note, PI_REQUEST_BOUNDS.memoryAgentNoteMaxChars);
    if (note) agentNotes.push({ agentId: raw.agentId, note });
  }

  // One budget for all the text: the oldest entries go first, then the
  // learner's lists from their ends, then the notes
  const entryLength = (entry: ClassMemoryEntry) =>
    textLength(entry.learnerQuestion) +
    entry.points.reduce((sum, point) => sum + textLength(point.gist), 0);
  const listLength = (list: string[]) => list.reduce((sum, item) => sum + textLength(item), 0);
  const totalLength = () =>
    entries.reduce((sum, entry) => sum + entryLength(entry), 0) +
    listLength(missedConcepts) +
    listLength(repeatedQuestions) +
    agentNotes.reduce((sum, note) => sum + textLength(note.note), 0);
  const overBudget = () => totalLength() > PI_REQUEST_BOUNDS.memoryTotalMaxChars;
  while (overBudget() && entries.length > 0) entries.shift();
  while (overBudget() && repeatedQuestions.length > 0) repeatedQuestions.pop();
  while (overBudget() && missedConcepts.length > 0) missedConcepts.pop();
  while (overBudget() && agentNotes.length > 0) agentNotes.pop();

  const learner: ClassMemoryLearner = {
    ...(missedConcepts.length > 0 ? { missedConcepts } : {}),
    ...(repeatedQuestions.length > 0 ? { repeatedQuestions } : {}),
  };
  const hasLearner = Object.keys(learner).length > 0;
  if (entries.length === 0 && olderTallies.length === 0 && !hasLearner && agentNotes.length === 0) {
    return undefined;
  }
  return {
    entries,
    ...(olderTallies.length > 0 ? { olderTallies } : {}),
    ...(hasLearner ? { learner } : {}),
    ...(agentNotes.length > 0 ? { agentNotes } : {}),
  };
}

function boundLectureProgress(
  value: unknown,
  sceneIds: ReadonlySet<string>,
): LectureProgress | undefined {
  if (!isBag(value) || !isBoundedId(value.sceneId) || !sceneIds.has(value.sceneId)) {
    return undefined;
  }
  const actionIndex = boundedCount(value.actionIndex, PI_REQUEST_BOUNDS.lectureActionIndexMax);
  return actionIndex === undefined ? undefined : { sceneId: value.sceneId, actionIndex };
}
