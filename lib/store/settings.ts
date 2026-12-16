/**
 * Settings Store
 *
 * The user's own preferences, persisted through the `@openmaic/storage`
 * KVStore in the `account` scope: playback, voice, speech input language,
 * agents and layout.
 *
 * Model and provider configuration is not here. It lives on the server, in
 * the workspace's model settings (`/api/model-config`, RFC #1701); the client
 * reads what it needs from there (`lib/model-settings`). Earlier builds kept
 * providers, keys and model choices in this store; the migration to version 5
 * sets them aside for a one-time import into the workspace
 * (`lib/legacy-browser-import/model-settings.ts`) and drops them.
 */

import { DOCK_DEFAULT_HEIGHT } from '@/lib/edit/dock-height';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { ASRProviderId } from '@/lib/audio/types';
import type { AgentVoiceOverride } from '@/lib/audio/voice-resolver';
import { isCustomASRProvider } from '@/lib/audio/types';
import { ASR_PROVIDERS, CUSTOM_ASR_DEFAULT_LANGUAGES } from '@/lib/audio/constants';
import { ownedVoiceScope, voiceAccountScope } from '@/lib/audio/voice-account';
import { modelSettingsClient } from '@/lib/model-settings/client';
import { createKVPersistStorage, purgeLegacyPersistKey } from '@/lib/store/kv-persist';
import {
  normalizeLegacyModelSettings,
  planModelSettingsImport,
  saveModelSettingsProposal,
  type LegacyModelSettingsState,
} from '@/lib/legacy-browser-import/model-settings';
import { keepUnimported } from '@/lib/legacy-browser-import/model-settings-unimported';
import {
  AUTO_AGENT_COUNT_MAX,
  AUTO_AGENT_COUNT_MIN,
  isClassAtmosphere,
  type ClassAtmosphere,
} from '@/lib/orchestration/persona-guide';

/** Persisted-blob version for zustand's `persist` `migrate` ladder. */
const SETTINGS_PERSIST_VERSION = 8;

/** The interaction panel's default width, and its floor after the v6 migration */
export const DEFAULT_CHAT_AREA_WIDTH = 360;
/** The interaction panel's drag-resize ceiling (chat-area.tsx MAX_WIDTH) */
const MAX_CHAT_AREA_WIDTH = 560;

/**
 * Bound after the store exists; see `onWriteRefused` for why it is not inlined.
 * The explicit annotation is what breaks the type cycle — inferring this from
 * the store would put the store back in its own definition.
 */
const recovery: { rehydrate?: () => void | Promise<void> } = {};

/** Available playback speed tiers */
export const PLAYBACK_SPEEDS = [1, 1.25, 1.5, 2] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

/**
 * Validate and resolve ASR language for a given provider.
 * Keeps current language if supported by the provider, otherwise falls back
 * to the provider's default supported language (or 'auto').
 */
export function getValidASRLanguage(providerId: ASRProviderId, currentLanguage?: string): string {
  if (!providerId || typeof providerId !== 'string') return 'auto';
  let supportedLanguages: readonly string[];
  if (isCustomASRProvider(providerId)) {
    supportedLanguages = CUSTOM_ASR_DEFAULT_LANGUAGES;
  } else {
    supportedLanguages =
      ASR_PROVIDERS[providerId as keyof typeof ASR_PROVIDERS]?.supportedLanguages || [];
  }
  const isLanguageValid = Boolean(
    typeof currentLanguage === 'string' &&
    currentLanguage &&
    supportedLanguages.includes(currentLanguage),
  );
  return isLanguageValid && currentLanguage ? currentLanguage : supportedLanguages[0] || 'auto';
}

/** Prefer provider auto-detection for an unset preference, otherwise resolve the UI locale. */
export function resolveASRLanguage(
  providerId: ASRProviderId,
  currentLanguage: string | undefined,
  locale: string,
): string {
  // 非空设置来自用户或旧版本，继续按原有规则校验，不能被界面语言覆盖。
  if (currentLanguage) return getValidASRLanguage(providerId, currentLanguage);
  const languages = isCustomASRProvider(providerId)
    ? CUSTOM_ASR_DEFAULT_LANGUAGES
    : ASR_PROVIDERS[providerId as keyof typeof ASR_PROVIDERS]?.supportedLanguages || [];
  // 语言课程中的发言可能不同于界面语言；提供商支持时优先自动识别。
  if (languages.includes('auto')) return 'auto';
  const normalizedLocale = locale.toLowerCase().replaceAll('_', '-');
  const baseLanguage = normalizedLocale.split('-')[0];
  const exact = languages.find((language) => language.toLowerCase() === normalizedLocale);
  const base = languages.find((language) => language.toLowerCase() === baseLanguage);
  const regional = languages.find((language) =>
    language.toLowerCase().startsWith(`${baseLanguage}-`),
  );
  return exact || base || regional || languages[0] || 'auto';
}

export interface SettingsState {
  /**
   * The narration voice the user picked, and the speech provider (registry
   * id) it was picked for. The workspace's `tts` slot decides the provider;
   * the voice applies while the slot names the provider it belongs to, and
   * that provider's default voice applies otherwise.
   */
  ttsVoice: string;
  ttsVoiceProviderId: string;
  /** The service a private voice was selected from. Older and portable picks omit it. */
  ttsVoiceAccount?: string;
  ttsSpeed: number;
  /** Speech input language; empty uses auto-detection when supported, otherwise the UI locale. */
  asrLanguage: string;

  /** Always open the outline review before generating scenes. */
  reviewOutlineEnabled: boolean;
  /**
   * When the workbench agent asks a question with a recommended option, choose
   * it for the user after a short countdown they can interrupt.
   */
  autoConfirmRecommendedAnswer: boolean;

  // Playback controls
  ttsMuted: boolean;
  ttsVolume: number; // 0-1, actual volume level
  autoPlayLecture: boolean;
  playbackSpeed: PlaybackSpeed;
  /**
   * While the lecture plays, a question (typed, 举手 or voice) goes to the
   * classroom's teaching assistant, who answers in the interaction panel
   * while the teacher keeps lecturing. Off, or without an assistant: the
   * teacher pauses at the end of the line and answers.
   */
  assistantAnswersDuringLecture: boolean;
  /**
   * The teacher may call on the learner by name with a direct question, as
   * on a classmate. Off (the default): nobody singles the learner out; a
   * question the teacher puts to the whole class still reaches them.
   */
  teacherMayCallOnLearner: boolean;

  // Agent settings
  selectedAgentIds: string[];
  agentMode: 'preset' | 'auto';
  /** Auto mode: the class size the learner picked, teacher included (see autoAgentCountSet) */
  autoAgentCount: number;
  /**
   * The learner picked `autoAgentCount` (I28). Off (the default, and every
   * blob from before the choice existed, whose 3 nobody chose): the model
   * decides how many classmates a course gets.
   */
  autoAgentCountSet: boolean;
  /**
   * Auto mode: what kind of classmates are generated (I28) — it only
   * describes the people when their personas are written. Never stored with
   * a course, and never sent to the classroom or the lecture. Unset: no
   * preference.
   */
  classAtmosphere?: ClassAtmosphere;
  /**
   * Per-agent voice picks made in the AgentBar, keyed by agent id. Lives here
   * (persisted) rather than on registry AgentConfig records because default
   * agents are reset from code and generated agents are rebuilt from IndexedDB
   * on every load. Highest-priority input to resolveAgentVoice.
   */
  agentVoiceOverrides: Record<string, AgentVoiceOverride>;
  /**
   * Whether agentMode/selectedAgentIds were explicitly set by the user (in the
   * AgentBar), as opposed to stage-derived defaults written by a classroom
   * load. Only a user-set selection carries across classrooms on restore.
   */
  agentSelectionIsUserSet: boolean;
  /**
   * The user's explicit preset classmates, parked while a course with its own
   * (generated) classmates is open: that course is taught by its own
   * classmates, and the preset choice comes back on the home page and in the
   * next course without generated classmates. Empty: nothing is parked.
   */
  parkedPresetAgentIds: string[];
  /** Always use the preset classmates, even in a course with its own classmates. */
  presetAgentsInGeneratedCourses: boolean;
  /** The classroom told the user once that a course's own classmates replaced their preset. */
  ownClassmatesNoticeSeen: boolean;

  // Layout preferences (persisted via localStorage)
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  chatAreaCollapsed: boolean;
  chatAreaWidth: number;
  /** The classroom dock, shared by both modes, so a switch never moves the canvas. */
  dockHeight: number;
  dockCollapsed: boolean;

  /**
   * The model settings of an earlier build, kept only while they could not be
   * set aside for the one-time import (storage full): they hold keys, which
   * are never dropped before they are durably staged. Staging is retried on
   * every load, and the field is removed once it succeeds.
   */
  legacyModelSettings?: Record<string, unknown>;

  // Voice actions
  /** Pick the narration voice of a speech provider (its registry id). */
  setTTSVoice: (voice: string, providerId: string) => void;
  setTTSSpeed: (speed: number) => void;
  setASRLanguage: (language: string) => void;
  setReviewOutlineEnabled: (enabled: boolean) => void;
  setAutoConfirmRecommendedAnswer: (enabled: boolean) => void;

  // Playback actions
  setTTSMuted: (muted: boolean) => void;
  setTTSVolume: (volume: number) => void;
  setAutoPlayLecture: (autoPlay: boolean) => void;
  setPlaybackSpeed: (speed: PlaybackSpeed) => void;
  setAssistantAnswersDuringLecture: (enabled: boolean) => void;
  setTeacherMayCallOnLearner: (enabled: boolean) => void;

  // Agent actions
  setSelectedAgentIds: (ids: string[]) => void;
  setAgentMode: (mode: 'preset' | 'auto') => void;
  /** Pick the class size (teacher included), or `null` to let the model decide */
  setAutoAgentCount: (count: number | null) => void;
  /** Pick the kind of class, or `undefined` for no preference */
  setClassAtmosphere: (atmosphere: ClassAtmosphere | undefined) => void;
  /** Set (or clear, with `undefined`) the persisted voice pick for one agent. */
  setAgentVoiceOverride: (agentId: string, voice: AgentVoiceOverride | undefined) => void;
  setAgentSelectionIsUserSet: (isUserSet: boolean) => void;
  setParkedPresetAgentIds: (ids: string[]) => void;
  setPresetAgentsInGeneratedCourses: (enabled: boolean) => void;
  setOwnClassmatesNoticeSeen: (seen: boolean) => void;
  /**
   * Bring parked preset classmates back as the user's explicit selection (the
   * home page, where new courses start; or "always use my preset classmates"
   * in the classroom). A no-op when nothing is parked.
   */
  restoreParkedPresetAgents: () => void;

  // Layout actions
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setChatAreaCollapsed: (collapsed: boolean) => void;
  setChatAreaWidth: (width: number) => void;
  setDockHeight: (height: number) => void;
  setDockCollapsed: (collapsed: boolean) => void;
}

/** The persisted fields: everything but the actions. */
const PERSISTED_FIELDS = [
  'ttsVoice',
  'ttsVoiceProviderId',
  'ttsVoiceAccount',
  'ttsSpeed',
  'asrLanguage',
  'reviewOutlineEnabled',
  'autoConfirmRecommendedAnswer',
  'ttsMuted',
  'ttsVolume',
  'autoPlayLecture',
  'playbackSpeed',
  'assistantAnswersDuringLecture',
  'teacherMayCallOnLearner',
  'selectedAgentIds',
  'agentMode',
  'autoAgentCount',
  'autoAgentCountSet',
  'classAtmosphere',
  'agentVoiceOverrides',
  'agentSelectionIsUserSet',
  'parkedPresetAgentIds',
  'presetAgentsInGeneratedCourses',
  'ownClassmatesNoticeSeen',
  'sidebarCollapsed',
  'sidebarWidth',
  'chatAreaCollapsed',
  'chatAreaWidth',
  'dockHeight',
  'dockCollapsed',
  'legacyModelSettings',
] as const satisfies readonly (keyof SettingsState)[];

export type PersistedSettings = Pick<SettingsState, (typeof PERSISTED_FIELDS)[number]>;

/** Only the known preference fields of a persisted blob. */
function pickPersisted(state: unknown): Partial<PersistedSettings> {
  const picked: Record<string, unknown> = {};
  if (!state || typeof state !== 'object') return picked;
  const record = state as Record<string, unknown>;
  for (const field of PERSISTED_FIELDS) {
    if (Object.hasOwn(record, field)) picked[field] = record[field];
  }
  return picked as Partial<PersistedSettings>;
}

/**
 * Stage the model settings of an earlier build for import, and keep the ones
 * no workspace provider can express (with their keys) in the browser; whether
 * both are durably kept.
 */
function stageLegacyModelSettings(legacy: LegacyModelSettingsState): boolean {
  const { proposal, unimportable } = planModelSettingsImport(legacy);
  return saveModelSettingsProposal(proposal) && keepUnimported(unimportable);
}

/**
 * The version 5 migration of a persisted blob of an earlier `version`: the
 * old shapes normalised, model settings set aside for import, the voice tied
 * to the provider it was picked for, and every provider field dropped, unless
 * setting them aside failed: then they are kept (in `legacyModelSettings`)
 * until a later load stages them.
 */
export function migrateSettingsToV5(
  persisted: Record<string, unknown>,
  version = 4,
): Partial<PersistedSettings> {
  const legacy = normalizeLegacyModelSettings(persisted, version);
  const next = pickPersisted(persisted);
  if (typeof legacy.ttsProviderId === 'string' && next.ttsVoiceProviderId === undefined) {
    next.ttsVoiceProviderId = legacy.ttsProviderId;
  }
  // Blobs from before the auto agent mode kept the preset roster.
  if (next.agentMode === undefined) next.agentMode = 'preset';
  if (!stageLegacyModelSettings(legacy)) {
    next.legacyModelSettings = legacy as Record<string, unknown>;
  }
  return next;
}

/**
 * The version 6 migration (the classroom redesign): both side panels open
 * once, because the conversation (and soon the composer) lives in the
 * interaction panel, and that panel is at least its new 360px default wide.
 * Collapsing afterwards persists as before.
 */
export function migrateSettingsToV6(
  persisted: Partial<PersistedSettings>,
): Partial<PersistedSettings> {
  const width =
    typeof persisted.chatAreaWidth === 'number' && Number.isFinite(persisted.chatAreaWidth)
      ? persisted.chatAreaWidth
      : DEFAULT_CHAT_AREA_WIDTH;
  return {
    ...persisted,
    sidebarCollapsed: false,
    chatAreaCollapsed: false,
    chatAreaWidth: Math.min(MAX_CHAT_AREA_WIDTH, Math.max(DEFAULT_CHAT_AREA_WIDTH, width)),
  };
}

/** A class size the generation run accepts: a whole number within its bounds */
export function clampAutoAgentCount(count: number): number {
  const whole = Number.isFinite(count) ? Math.round(count) : AUTO_AGENT_COUNT_MIN;
  return Math.min(AUTO_AGENT_COUNT_MAX, Math.max(AUTO_AGENT_COUNT_MIN, whole));
}

/**
 * The class the learner asked an auto-generated roster for (I28), as a
 * generation run's `agents` takes it in auto mode: the size only once the
 * learner picked one (else the model decides), the atmosphere only when set
 * and known. Both are checked here, so the run never refuses them.
 */
export function autoClassRequest(
  settings: Pick<SettingsState, 'autoAgentCount' | 'autoAgentCountSet' | 'classAtmosphere'>,
): { count?: number; atmosphere?: ClassAtmosphere } {
  return {
    ...(settings.autoAgentCountSet && typeof settings.autoAgentCount === 'number'
      ? { count: clampAutoAgentCount(settings.autoAgentCount) }
      : {}),
    ...(isClassAtmosphere(settings.classAtmosphere)
      ? { atmosphere: settings.classAtmosphere }
      : {}),
  };
}

/** Set when a load staged kept model settings: the store writes itself back without them. */
let stagedOnLoad = false;

/** Bound after the store exists, like `recovery` (a self-reference would widen its type). */
const rewrite: { run?: () => void } = {};

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      ttsVoice: 'default',
      ttsVoiceProviderId: '',
      ttsSpeed: 1.0,
      // 留空后在录音时解析界面语言，避免初次加载或后续切换语言时固定为中文。
      asrLanguage: '',
      reviewOutlineEnabled: false,
      autoConfirmRecommendedAnswer: true,

      // Playback controls
      ttsMuted: false,
      ttsVolume: 1,
      autoPlayLecture: false,
      playbackSpeed: 1,
      // Blobs persisted before this field pick it up through merge
      assistantAnswersDuringLecture: true,
      // Off until the casting stats say otherwise (I10.5); older blobs merge it in
      teacherMayCallOnLearner: false,

      // Agents
      selectedAgentIds: ['default-1', 'default-2', 'default-3'],
      agentMode: 'auto' as const,
      autoAgentCount: 3,
      // Older blobs merge these in: the model keeps deciding, no class preference
      autoAgentCountSet: false,
      classAtmosphere: undefined,
      agentVoiceOverrides: {},
      agentSelectionIsUserSet: false,
      // Blobs persisted before these fields pick them up through merge
      parkedPresetAgentIds: [],
      presetAgentsInGeneratedCourses: false,
      ownClassmatesNoticeSeen: false,

      // Layout preferences
      // Keep the page list visible on first load so slide previews are discoverable.
      sidebarCollapsed: false,
      sidebarWidth: 220,
      chatAreaCollapsed: false,
      chatAreaWidth: DEFAULT_CHAT_AREA_WIDTH,
      dockHeight: DOCK_DEFAULT_HEIGHT,
      dockCollapsed: false,

      setTTSVoice: (voice, providerId) => {
        const service = voiceAccountScope(modelSettingsClient.getState().view, providerId, voice);
        const account = ownedVoiceScope(service);
        // The picker releases private choices once their owner has been read.
        if (service && !account) return;
        set({
          ttsVoice: voice,
          ttsVoiceProviderId: providerId,
          ttsVoiceAccount: account,
        });
      },
      setTTSSpeed: (speed) => set({ ttsSpeed: speed }),
      setASRLanguage: (language) => set({ asrLanguage: language }),
      setReviewOutlineEnabled: (enabled) => set({ reviewOutlineEnabled: enabled }),
      setAutoConfirmRecommendedAnswer: (enabled) => set({ autoConfirmRecommendedAnswer: enabled }),

      setTTSMuted: (muted) => set({ ttsMuted: muted }),
      setTTSVolume: (volume) => set({ ttsVolume: Math.max(0, Math.min(1, volume)) }),
      setAutoPlayLecture: (autoPlay) => set({ autoPlayLecture: autoPlay }),
      setPlaybackSpeed: (speed) => set({ playbackSpeed: speed }),
      setAssistantAnswersDuringLecture: (enabled) =>
        set({ assistantAnswersDuringLecture: enabled }),
      setTeacherMayCallOnLearner: (enabled) => set({ teacherMayCallOnLearner: enabled }),

      setSelectedAgentIds: (ids) => set({ selectedAgentIds: ids }),
      setAgentMode: (mode) => set({ agentMode: mode }),
      setAutoAgentCount: (count) =>
        set(
          count === null
            ? { autoAgentCountSet: false }
            : { autoAgentCount: clampAutoAgentCount(count), autoAgentCountSet: true },
        ),
      setClassAtmosphere: (atmosphere) =>
        set({ classAtmosphere: isClassAtmosphere(atmosphere) ? atmosphere : undefined }),
      setAgentVoiceOverride: (agentId, voice) =>
        set((state) => {
          const next = { ...state.agentVoiceOverrides };
          if (voice) {
            next[agentId] = voice;
          } else {
            delete next[agentId];
          }
          return { agentVoiceOverrides: next };
        }),
      setAgentSelectionIsUserSet: (isUserSet) => set({ agentSelectionIsUserSet: isUserSet }),
      setParkedPresetAgentIds: (ids) => set({ parkedPresetAgentIds: ids }),
      setPresetAgentsInGeneratedCourses: (enabled) =>
        set({ presetAgentsInGeneratedCourses: enabled }),
      setOwnClassmatesNoticeSeen: (seen) => set({ ownClassmatesNoticeSeen: seen }),
      restoreParkedPresetAgents: () =>
        set((state) => {
          const parked = Array.isArray(state.parkedPresetAgentIds)
            ? state.parkedPresetAgentIds
            : [];
          if (parked.length === 0) return {};
          return {
            agentMode: 'preset' as const,
            selectedAgentIds: [...parked],
            agentSelectionIsUserSet: true,
            parkedPresetAgentIds: [],
          };
        }),

      setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
      setSidebarWidth: (width) => set({ sidebarWidth: width }),
      setChatAreaCollapsed: (collapsed) => set({ chatAreaCollapsed: collapsed }),
      setDockHeight: (height) => set({ dockHeight: height }),
      setDockCollapsed: (collapsed) => set({ dockCollapsed: collapsed }),
      setChatAreaWidth: (width) => set({ chatAreaWidth: width }),
    }),
    {
      name: 'settings-storage',
      storage: createKVPersistStorage<Partial<PersistedSettings>>('account', {
        // One recovery attempt when a write is refused because hydration never
        // succeeded — the backend may have come back since. Routed through a
        // variable assigned below rather than naming the store directly: a
        // self-reference here would make the store's own type circular, and
        // every `useSettingsStore(s => ...)` selector would silently widen to
        // `any`.
        onWriteRefused: () => recovery.rehydrate?.(),
      }),
      version: SETTINGS_PERSIST_VERSION,
      partialize: (state) => pickPersisted(state),
      migrate: (persistedState: unknown, version: number) => {
        const state = { ...((persistedState as Record<string, unknown> | null) ?? {}) };
        // v4 → v5: model settings move to the server (RFC #1701).
        const v5 = version < 5 ? migrateSettingsToV5(state, version) : pickPersisted(state);
        const next = version < 6 ? migrateSettingsToV6(v5) : v5;
        // v6 → v7: Learn and Edit share one page list. Its fold is the Learn one
        // (`sidebarCollapsed`); only Edit ever remembered a width.
        if (version < 7 && typeof state.editRailWidth === 'number') {
          next.sidebarWidth = state.editRailWidth;
        }
        // v8 moves the question composer into the interaction panel. Show its new
        // location on the first visit after upgrading, then respect the saved choice.
        if (version < 8) next.chatAreaCollapsed = false;
        return next;
      },
      // Only known preference fields reach the state; anything else a blob
      // carries (fields of earlier builds) is ignored. Model settings kept
      // because staging them failed are staged again here.
      merge: (persistedState, currentState) => {
        const persisted = pickPersisted(persistedState);
        const legacy = persisted.legacyModelSettings;
        if (legacy && stageLegacyModelSettings(legacy as LegacyModelSettingsState)) {
          delete persisted.legacyModelSettings;
          stagedOnLoad = true;
        }
        return { ...currentState, ...persisted };
      },
      onRehydrateStorage: () => (state) => {
        if (!stagedOnLoad || !state) return;
        stagedOnLoad = false;
        // Write the store back without the staged model settings (and keys).
        rewrite.run?.();
      },
    },
  ),
);

// Bound after the store exists so the `onWriteRefused` hook above stays free of
// a self-reference (see the comment there).
recovery.rehydrate = () => useSettingsStore.persist.rehydrate();
rewrite.run = () => useSettingsStore.setState({ legacyModelSettings: undefined });

// Best-effort, fire-and-forget: drop the pre-cutover raw `localStorage` blob.
// It is never read (this store does not migrate legacy data), and the old blob
// holds plaintext provider API keys, so clearing it is a small security win. No
// correctness depends on it.
purgeLegacyPersistKey('settings-storage');
