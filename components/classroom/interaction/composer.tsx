'use client';

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import { Hand, Loader2, Mic, MicOff, Quote, Send, Square, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { HandState } from '@/lib/playback';
import {
  useComposerController,
  type InputActivityKind,
  type SendClassroomMessage,
} from './use-composer-controller';
import {
  useQueuedQuestionEffects,
  type FocusTarget,
  type QueuedQuestionState,
} from './use-queued-question-effects';
import { ComposerStatusRows } from './composer-status-rows';
import {
  addMention,
  type MentionCandidate,
  type MentionRosterMember,
} from '@/lib/chat/agent-mention';
import { useAgentMention } from './use-agent-mention';
import { AgentMentionMenu, mentionOptionId } from './agent-mention-menu';
import { MentionTextarea } from './mention-textarea';

/** What the shell asks of the panel composer (shortcuts, the stream's "continue") */
export interface ComposerHandle {
  /** Focus the textarea as the user would (T): reports text activation */
  focus: () => void;
  /** Focus the textarea without reporting activation (a soft-closing session continues) */
  openTextInput: () => void;
  /** Start recording, or stop and transcribe (V) */
  toggleVoice: () => void;
  /** Leave the composer (Escape): blur the textarea and drop any recording; the draft stays */
  dismiss: () => void;
  /** 举手 / 放下, as the 举手 slot does (H) */
  toggleHand: () => void;
  /**
   * Address the draft to someone ("ask them" on a classmate card, I23):
   * "@Name " in front, unless already there, and focus the textarea
   */
  mention: (name: string) => void;
}

/**
 * A text-less raised hand (HandRaiseFlow.dc.html): raised while the line
 * finishes, then called — the classroom pauses for the learner.
 */
export interface ComposerHand {
  readonly state: HandState | null;
  /** What a raised hand waits for: the line in flight (default) or another step */
  readonly waitsFor?: 'sentence' | 'step';
  /** False when no hand can go up (the engine refused) */
  readonly onRaise: () => boolean;
  /** False when no hand was up */
  readonly onLower: () => boolean;
  /**
   * Raised to the teaching assistant: the lecture keeps playing and the
   * assistant answers in the chat (the row says so; no line to wait for)
   */
  readonly assistant?: boolean;
}

/** The composer reference chip: 互动白板 · 公式 · summary */
export interface ComposerReferenceChip {
  sceneLabel: string;
  elementType: string;
  displaySummary: string;
}

export interface ComposerProps {
  readonly composerRef?: Ref<ComposerHandle>;
  /** An agent bubble appeared: the send cooldown ends */
  readonly speakingAgentId?: string | null;
  readonly isStreaming?: boolean;
  readonly canSendMessage?: () => boolean;
  readonly onMessageSend?: SendClassroomMessage;
  /** Which input became active: voice pauses narration (the mic would record it); text does not */
  readonly onInputActivate?: (kind: 'text' | 'voice') => void;
  /** Voice input is over (sent, cancelled, nothing heard, failed, or back into the draft) */
  readonly onVoiceEnd?: () => void;
  readonly onUserInputActivity?: (kind: InputActivityKind) => void;
  readonly elementReferencePill?: ComposerReferenceChip;
  readonly onClearElementReference?: () => void;
  readonly queuedQuestion?: QueuedQuestionState | null;
  readonly onCancelQueuedQuestion?: () => void;
  /**
   * The bare raised hand behind 举手. Without it 举手 only focuses the
   * textarea (a question sent mid-line still waits for the line).
   */
  readonly hand?: ComposerHand;
  /** Engine getSpeechProgress: the raised hand's progress bar */
  readonly getSpeechProgress?: () => number | null;
  /** The director handed the floor to the learner */
  readonly isCueUser?: boolean;
  readonly cueUserOptions?: readonly string[];
  /**
   * The director's cue in its own words (its question to the learner, or a
   * neutral hand-back), shown and announced instead of 轮到你发言了 · 课堂已暂停,
   * which stays for a called hand
   */
  readonly cueStatusText?: string;
  /** The director's cue asks the learner a question: the box invites an answer */
  readonly cueAsksLearner?: boolean;
  /** A Q&A or discussion is open: the learner speaks without raising a hand */
  readonly isLiveSession?: boolean;
  /** The open session is the learner's Q&A: the box invites a follow-up */
  readonly isFollowUp?: boolean;
  /**
   * Questions go to the teaching assistant while the teacher keeps lecturing:
   * 举手 says the assistant answers in the chat instead of after this line
   */
  readonly assistantAnswers?: boolean;
  /**
   * Composing — recording, or a focused box with a draft: the shell holds
   * auto-advance and treats Escape as closing the composer
   */
  readonly onInteractionChange?: (active: boolean) => void;
  /**
   * A question became the learner's line: sent now, or a raised hand
   * delivered (the fullscreen overlay shows it; the stream has its own bubble)
   */
  readonly onUserMessage?: (text: string) => void;
  /** A question went out, now or queued: the fullscreen card closes */
  readonly onSent?: () => void;
  /**
   * `touch` (tablet and narrower, TabletLandscape.dc.html): 44px pills and
   * round buttons, 15px text
   */
  readonly density?: 'default' | 'touch';
  /**
   * The stacked layouts start the textarea lower: 64px on `stacked`
   * (TabletPortrait.dc.html), 48px on `phone` (ClassroomPhone.dc.html)
   */
  readonly layout?: 'panel' | 'stacked' | 'phone';
  /**
   * The people the learner may address with "@" (I23): typing "@" offers
   * them, and a pick writes "@Name " into the draft. None: no menu.
   */
  readonly mentionCandidates?: readonly MentionCandidate[];
  readonly className?: string;
}

/** No @ menu: a stable empty list */
const NO_CANDIDATES: readonly MentionCandidate[] = [];

// The textarea grows from three lines (72px; fewer on the stacked layouts) and
// scrolls past ~seven
const TEXTAREA_MIN_HEIGHT_PX = { panel: 72, stacked: 64, phone: 48 } as const;
const TEXTAREA_MIN_HEIGHT_CLASS = {
  panel: 'min-h-[72px]',
  stacked: 'min-h-16',
  phone: 'min-h-12',
} as const;
export const COMPOSER_TEXTAREA_MAX_HEIGHT_PX = 160;

// The recording row's bars; the reduced-motion fallback is a static scale
function RecordingWave() {
  return (
    <span
      aria-hidden="true"
      className="ml-auto inline-flex h-4 items-center gap-0.5 text-accent-text"
    >
      {[0, 0.12, 0.24, 0.36, 0.48].map((delay) => (
        <i
          key={delay}
          className="block h-4 w-[2.5px] origin-center rounded-[2px] bg-current motion-reduce:scale-y-[0.6] motion-safe:animate-[caption-wave_1s_ease-in-out_infinite]"
          style={{ animationDelay: `${delay}s` }}
        />
      ))}
    </span>
  );
}

const roundButton =
  'flex size-8 shrink-0 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-95';
/* The 举手 / 放下 / 取消 pills (the padding and fill come from each pill) */
const pillSize = (touch: boolean) =>
  touch ? 'h-11 gap-1 text-sm pr-3.5 pl-3' : 'h-8 gap-1 text-[13px] pr-3 pl-2.5';

/**
 * The interaction panel's composer (Classroom.dc.html): an 18px-radius box
 * with the element-reference chip, an always-visible textarea and a bottom
 * row of 举手, voice and send; status rows above it for a raised hand or the
 * learner's cue; recording replaces the textarea.
 *
 * Focusing reports text activation (typing never pauses the lecture),
 * recording reports voice (it pauses it). The shell counts the composer as
 * composing only while it records or a focused box holds a draft: focus
 * that stays after a send, or a draft left in an unfocused box, holds nothing.
 */
export function Composer({
  composerRef,
  speakingAgentId,
  isStreaming,
  canSendMessage,
  onMessageSend,
  onInputActivate,
  onVoiceEnd,
  onUserInputActivity,
  elementReferencePill,
  onClearElementReference,
  queuedQuestion,
  onCancelQueuedQuestion,
  hand,
  getSpeechProgress,
  isCueUser,
  cueUserOptions,
  cueStatusText,
  cueAsksLearner,
  isLiveSession,
  isFollowUp,
  assistantAnswers,
  onInteractionChange,
  onUserMessage,
  onSent,
  density = 'default',
  layout = 'panel',
  mentionCandidates,
  className,
}: ComposerProps) {
  const { t } = useI18n();
  const touch = density === 'touch';
  const round = touch ? cn(roundButton, 'size-11') : roundButton;
  const roundIcon = touch ? 'size-[18px]' : 'size-4';
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [isFocused, setIsFocused] = useState(false);

  // Programmatic focus that must not count as the user opening the input
  // (a returned draft, a delivered question's follow-up, a continued session)
  const quietFocusRef = useRef(false);
  const focusQuietly = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea || document.activeElement === textarea) return;
    quietFocusRef.current = true;
    textarea.focus();
    // Hidden (collapsed panel, 笔记 tab): no focus event will consume the flag
    if (document.activeElement !== textarea) quietFocusRef.current = false;
  }, []);

  // Focus the textarea once it is shown again: 'quiet' for text handed back
  // (a returned draft, a continued session), 'user' for T over a recording
  const pendingFocusRef = useRef<'quiet' | 'user' | null>(null);
  const controller = useComposerController({
    speakingAgentId,
    isStreaming,
    canSendMessage,
    onMessageSend,
    onUserMessage,
    onSent,
    onInputActivate,
    onVoiceEnd,
    onUserInputActivity,
    onClearElementReference,
    onTextInputOpened: () => {
      pendingFocusRef.current = 'quiet';
    },
    hand: hand ? { state: hand.state, onRaise: hand.onRaise, onLower: hand.onLower } : undefined,
  });
  const { voice, isSendCooldown } = controller;
  const mentionMenuId = useId();
  // The names the draft may address, drawn in the accent as they are typed
  const mentionRoster = useMemo<MentionRosterMember[]>(
    () =>
      (mentionCandidates ?? NO_CANDIDATES).map((candidate) => ({
        id: candidate.id,
        role: candidate.role,
        names: [candidate.name],
      })),
    [mentionCandidates],
  );
  const mention = useAgentMention({
    candidates: mentionCandidates ?? NO_CANDIDATES,
    draft: controller.draft,
    setDraft: controller.setDraft,
    textareaRef,
  });

  /** Focus as the user would (T): onFocus reports text activation */
  const focusAsUser = useCallback(() => {
    const tryFocus = () => {
      textareaRef.current?.focus();
      return document.activeElement === textareaRef.current;
    };
    // The panel may only now be expanding or switching to 互动
    if (!tryFocus()) requestAnimationFrame(tryFocus);
  }, []);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending || !textareaRef.current) return;
    pendingFocusRef.current = null;
    if (pending === 'quiet') focusQuietly();
    else focusAsUser();
  });

  // A delivered question hands a keyboard user on 撤回 to the textarea —
  // quietly, since reporting it would pause the answer that is starting
  const focusTargetRef = useRef<FocusTarget | null>(null);
  const setTextarea = useCallback(
    (node: HTMLTextAreaElement | null) => {
      textareaRef.current = node;
      focusTargetRef.current = node ? { focus: focusQuietly } : null;
    },
    [focusQuietly],
  );
  const {
    statusRef: queuedStatusRef,
    pillRef: queuedRowRef,
    liveText: queuedLiveText,
    isQueued,
    label: queuedLabel,
    handLabel,
    announceHandLowered,
    isHandRaised,
    isHandCalled,
    speechProgress,
  } = useQueuedQuestionEffects({
    queuedQuestion,
    isSendCooldown,
    isSendCoolingDown: controller.isSendCoolingDown,
    // The stream shows the delivered question as the learner's bubble on its own
    onDelivered: (text) => onUserMessage?.(text),
    onReturned: controller.restoreDraft,
    focusTargetRef,
    handState: hand?.state,
    handWaitsFor: hand?.waitsFor,
    handToAssistant: hand?.assistant,
    isCueUser,
    cueStatusText,
    getSpeechProgress,
  });
  // Called hand or the director's cue: the floor is the learner's
  const isCued = !!isCueUser || isHandCalled;

  /**
   * The 举手 slot. Up: a bare hand while the lecture plays (called at the end
   * of the line; at once when paused or idle) — refused, the textarea takes
   * focus for a question instead. Down: the hand, or the waiting question.
   */
  const raiseHand = () => {
    if (isLiveSession) return;
    if (!hand || !controller.hand.toggle()) textareaRef.current?.focus();
  };
  const withdrawQuestion = () => {
    if (!onCancelQueuedQuestion) return;
    announceHandLowered();
    onCancelQueuedQuestion();
  };
  const lowerHand = () => {
    if (controller.hand.state) {
      if (controller.hand.toggle()) announceHandLowered();
    } else {
      withdrawQuestion();
    }
  };

  const isRecordingSurface = voice.isOpen || voice.isProcessing;
  // Focus alone is not composing: it stays in the box after a send, and an
  // empty focused box must not hold auto-play's scene advance
  const isComposing =
    voice.isOpen ||
    voice.isRecording ||
    voice.isProcessing ||
    (isFocused && controller.draft.trim().length > 0);
  useEffect(() => {
    onInteractionChange?.(isComposing);
    return () => {
      if (isComposing) onInteractionChange?.(false);
    };
  }, [isComposing, onInteractionChange]);

  // Mic, stop and 取消 unmount the control that was activated: carry focus to
  // the recording controls, then back to the textarea, instead of <body>
  const stopButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const carryFocusRef = useRef(false);
  const noteFocusOn = (control: HTMLElement) => {
    carryFocusRef.current = document.activeElement === control;
  };
  useEffect(() => {
    if (!carryFocusRef.current) return;
    const active = document.activeElement;
    // Only where focus was lost with the control (or sits on 取消 as stop
    // appears) — never take it from elsewhere
    if (active && active !== document.body && active !== cancelButtonRef.current) {
      carryFocusRef.current = false;
      return;
    }
    if (isRecordingSurface) {
      (stopButtonRef.current ?? cancelButtonRef.current)?.focus();
    } else {
      carryFocusRef.current = false;
      focusQuietly();
    }
  }, [focusQuietly, isRecordingSurface, voice.isRecording]);

  // Announced through an always-mounted region: one that mounts with its text is often missed
  const voiceLiveText = voice.isProcessing
    ? t('roundtable.processing')
    : voice.isOpen || voice.isRecording
      ? t('roundtable.listening')
      : '';

  // Grow with the draft between three lines and the cap, then scroll
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(
      Math.max(textarea.scrollHeight, TEXTAREA_MIN_HEIGHT_PX[layout]),
      COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
    )}px`;
  }, [controller.draft, isRecordingSurface, layout]);

  useImperativeHandle(
    composerRef,
    () => ({
      focus: () => {
        // T over a recording drops it and types instead, as the strip's T
        // did; the textarea is focused once it replaces the recording row
        if (voice.isOpen || voice.isProcessing) {
          pendingFocusRef.current = 'user';
          voice.dismiss();
          return;
        }
        focusAsUser();
      },
      openTextInput: controller.openTextInput,
      toggleVoice: () => {
        if (voice.available) voice.toggle();
      },
      dismiss: () => {
        textareaRef.current?.blur();
        controller.dismiss();
      },
      toggleHand: () => {
        if (isQueued || controller.hand.state) lowerHand();
        else raiseHand();
      },
      mention: (name: string) => {
        controller.setDraft(addMention(controller.draft, name));
        if (voice.isOpen || voice.isProcessing) {
          pendingFocusRef.current = 'user';
          voice.dismiss();
          return;
        }
        focusAsUser();
      },
    }),
    // No deps: the controller (and the 举手 slot's handlers) are new each render
  );

  // The 举手 slot reads 放下 while a hand is up: a bare hand (raised or
  // called) or a question waiting for the line
  const handRaised = isQueued || isHandRaised || isHandCalled;
  const canSend = controller.draft.trim().length > 0 && !isSendCooldown;
  const placeholder = isCued
    ? t(
        cueAsksLearner && !isHandCalled
          ? 'stage.composer.answerPlaceholder'
          : 'stage.composer.cuePlaceholder',
      )
    : isHandRaised
      ? t('stage.composer.raisedPlaceholder')
      : isFollowUp
        ? t('stage.composer.followUpPlaceholder')
        : // A referenced element frames the question (WhiteboardStates.dc.html)
          elementReferencePill
          ? t('stage.composer.referencePlaceholder', { type: elementReferencePill.elementType })
          : mentionCandidates?.length
            ? t('stage.composer.mentionPlaceholder')
            : t('roundtable.inputPlaceholder');

  return (
    <div
      data-testid="classroom-composer"
      data-density={density}
      className={cn(
        'shrink-0 border-t border-line bg-background pt-2.5 pb-3',
        touch ? 'px-2.5' : 'px-3',
        className,
      )}
    >
      {/* Always mounted: a live region that appears together with its text is
          often not announced. Also where focus parks if the row unmounts under it. */}
      <span
        ref={queuedStatusRef}
        role="status"
        aria-live="polite"
        tabIndex={-1}
        className="sr-only"
      >
        {queuedLiveText}
      </span>
      <span role="status" aria-live="polite" className="sr-only">
        {voiceLiveText}
      </span>
      {/* Everything but the live regions: a host that hides the composer
          (the fullscreen card) hides this and keeps the regions announcing */}
      <div data-composer-body="">
        <ComposerStatusRows
          queuedText={isQueued ? (queuedQuestion?.text ?? '') : isHandRaised ? '' : null}
          queuedKind={isQueued ? 'question' : 'hand'}
          queuedLabel={isQueued ? queuedLabel : handLabel}
          speechProgress={speechProgress}
          onCancelQueued={isQueued ? withdrawQuestion : lowerHand}
          queuedRowRef={queuedRowRef}
          isCueUser={isCued}
          cueText={isHandCalled ? undefined : cueStatusText}
        />
        {isCued && !!cueUserOptions?.length && !voice.isOpen && !controller.draft && (
          <div
            role="group"
            aria-label={t('roundtable.yourTurn')}
            data-testid="cue-user-options"
            className="mb-2 grid gap-1.5"
          >
            {cueUserOptions.map((option) => (
              <button
                key={option}
                type="button"
                title={option}
                className="truncate rounded-md border border-line px-3 py-1.5 text-left text-sm hover:bg-subtle"
                onClick={() => controller.send(option)}
              >
                {option}
              </button>
            ))}
          </div>
        )}
        <div
          data-testid="composer-box"
          data-state={isCued ? 'cue' : isRecordingSurface ? 'voice' : 'default'}
          className={cn(
            'relative flex flex-col gap-1.5 rounded-[18px] border bg-background pb-2 pl-3.5 transition-[border-color,box-shadow]',
            touch ? 'pt-2 pr-2' : 'pt-2.5 pr-2.5',
            isCued
              ? 'border-warning ring-1 ring-warning'
              : isRecordingSurface
                ? 'border-accent-line ring-[3px] ring-accent-soft'
                : 'border-line shadow-xs focus-within:border-line-strong',
          )}
        >
          {mention.isOpen && !isRecordingSurface && (
            <AgentMentionMenu
              id={mentionMenuId}
              candidates={mention.matches}
              activeIndex={mention.activeIndex}
              onPick={mention.pick}
              onHighlight={mention.setHighlight}
            />
          )}
          {elementReferencePill && (
            <div
              data-testid="slide-element-reference-pill"
              className="inline-flex h-7 max-w-full items-center gap-1.5 self-start rounded-full border border-accent-line bg-accent-soft pr-1 pl-2.5 text-xs"
            >
              <Quote aria-hidden="true" className="size-3 shrink-0 fill-accent-text stroke-none" />
              <span className="shrink-0 font-semibold text-accent-hover dark:text-accent-text">
                {elementReferencePill.sceneLabel} · {elementReferencePill.elementType} ·
              </span>
              <span
                className="min-w-0 truncate text-icon"
                title={elementReferencePill.displaySummary}
              >
                {elementReferencePill.displaySummary}
              </span>
              <button
                type="button"
                onClick={controller.clearReference}
                aria-label={t('chat.elementReference.clear')}
                title={t('chat.elementReference.clear')}
                className={cn(
                  'relative flex size-[22px] shrink-0 items-center justify-center rounded-full text-icon transition-colors hover:bg-background hover:text-fg cursor-pointer',
                  // Touch: an invisible 44px hit area around the 22px glyph
                  touch && "before:absolute before:-inset-[11px] before:content-['']",
                )}
              >
                <X className="size-3 stroke-[2.25]" />
              </button>
            </div>
          )}

          {/* Keyed: the two rows must not share DOM nodes (a reused button
            would keep focus while turning into a different control) */}
          {isRecordingSurface ? (
            <Fragment key="voice">
              <div
                className={cn('flex items-center gap-2.5 pr-1', TEXTAREA_MIN_HEIGHT_CLASS[layout])}
              >
                {voice.isProcessing ? (
                  <Loader2
                    aria-hidden="true"
                    className="size-4 shrink-0 animate-spin text-accent-text"
                  />
                ) : (
                  <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-danger" />
                )}
                <span className="text-sm font-semibold text-accent-hover dark:text-accent-text">
                  {voice.isProcessing ? t('roundtable.processing') : t('roundtable.listening')}
                </span>
                {!voice.isProcessing && <RecordingWave />}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  ref={cancelButtonRef}
                  type="button"
                  aria-label={t('stage.composer.cancelRecording')}
                  onClick={(event) => {
                    noteFocusOn(event.currentTarget);
                    voice.dismiss();
                  }}
                  className={cn(
                    'flex shrink-0 items-center rounded-full bg-subtle font-semibold text-fg-secondary transition-colors hover:text-fg cursor-pointer',
                    pillSize(touch),
                  )}
                >
                  <X aria-hidden="true" className="size-3.5" />
                  {t('common.cancel')}
                </button>
                {voice.isRecording && (
                  <button
                    ref={stopButtonRef}
                    type="button"
                    aria-label={t('roundtable.stopRecording')}
                    onClick={(event) => {
                      noteFocusOn(event.currentTarget);
                      voice.toggle();
                    }}
                    className={cn(
                      round,
                      'ml-auto bg-primary text-primary-foreground hover:bg-primary/90 cursor-pointer',
                    )}
                  >
                    <Square aria-hidden="true" className="size-3 fill-current stroke-none" />
                  </button>
                )}
              </div>
            </Fragment>
          ) : (
            <Fragment key="text">
              <MentionTextarea
                ref={setTextarea}
                roster={mentionRoster}
                {...controller.textareaProps}
                onChange={(event) => {
                  controller.textareaProps.onChange(event);
                  mention.sync(event.target.value, event.target.selectionStart);
                }}
                onSelect={(event) =>
                  mention.sync(event.currentTarget.value, event.currentTarget.selectionStart)
                }
                aria-label={t('roundtable.textInput')}
                aria-autocomplete={mentionCandidates?.length ? 'list' : undefined}
                aria-controls={mention.isOpen ? mentionMenuId : undefined}
                aria-activedescendant={
                  mention.isOpen ? mentionOptionId(mentionMenuId, mention.activeIndex) : undefined
                }
                placeholder={placeholder}
                rows={3}
                onFocus={(event) => {
                  setIsFocused(true);
                  mention.sync(event.currentTarget.value, event.currentTarget.selectionStart);
                  if (quietFocusRef.current) {
                    quietFocusRef.current = false;
                    return;
                  }
                  controller.activateText();
                }}
                onBlur={() => {
                  setIsFocused(false);
                  mention.close();
                }}
                onKeyDown={(event) => {
                  // The open @ menu owns ↑ / ↓, Enter, Tab and Escape
                  if (mention.onKeyDown(event)) return;
                  // Escape leaves the box even when the shell does not count it
                  // as composing (an empty draft); an IME's Escape stays its own
                  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                    event.currentTarget.blur();
                    return;
                  }
                  controller.textareaProps.onKeyDown(event);
                }}
                className={cn(
                  'block w-full resize-none overflow-y-auto border-0 bg-transparent pt-0.5 pr-1 leading-[1.6] text-fg shadow-none outline-none placeholder:text-fg-tertiary focus:ring-0',
                  TEXTAREA_MIN_HEIGHT_CLASS[layout],
                  touch ? 'text-[15px]' : 'text-sm',
                )}
                style={{ maxHeight: COMPOSER_TEXTAREA_MAX_HEIGHT_PX }}
              />
              <div className="flex items-center gap-1.5">
                {handRaised ? (
                  <button
                    type="button"
                    data-testid="composer-lower-hand"
                    aria-pressed="true"
                    title={t('stage.composer.lowerHandHint')}
                    onClick={lowerHand}
                    className={cn(
                      // The board's #f59e0b with white text is about 2.1:1; the warning
                      // token pair keeps the amber look at AA contrast (5:1). Hover darkens
                      // the fill (a /90 fade would let the white composer through, ≈4.2:1).
                      'flex shrink-0 items-center rounded-full bg-warning font-semibold text-warning-foreground transition-[color,background-color,filter] hover:brightness-90 cursor-pointer',
                      pillSize(touch),
                    )}
                  >
                    <Hand aria-hidden="true" className={touch ? 'size-4' : 'size-[15px]'} />
                    {t('stage.composer.lowerHand')}
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="composer-raise-hand"
                    disabled={isLiveSession}
                    title={
                      isLiveSession
                        ? t('stage.composer.raiseHandInLiveSession')
                        : assistantAnswers
                          ? t('stage.composer.raiseHandHintAssistant')
                          : t('stage.composer.raiseHandHint')
                    }
                    onClick={raiseHand}
                    className={cn(
                      'flex shrink-0 items-center rounded-full bg-subtle font-semibold text-fg-secondary transition-colors hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer',
                      pillSize(touch),
                    )}
                  >
                    <Hand
                      aria-hidden="true"
                      className={cn('text-warning', touch ? 'size-4' : 'size-[15px]')}
                    />
                    {t('stage.composer.raiseHand')}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={
                    voice.available
                      ? t('roundtable.voiceInput')
                      : t('roundtable.voiceInputDisabled')
                  }
                  title={
                    voice.available
                      ? t('roundtable.voiceInput')
                      : t('roundtable.voiceInputDisabled')
                  }
                  disabled={!voice.available || isSendCooldown}
                  onClick={(event) => {
                    noteFocusOn(event.currentTarget);
                    voice.toggle();
                  }}
                  className={cn(
                    round,
                    'disabled:cursor-not-allowed disabled:opacity-50',
                    isCued
                      ? 'bg-accent-soft text-accent-text'
                      : 'bg-subtle text-icon enabled:hover:text-fg',
                    voice.available && 'cursor-pointer',
                  )}
                >
                  {voice.available ? (
                    <Mic aria-hidden="true" className={roundIcon} />
                  ) : (
                    <MicOff aria-hidden="true" className={roundIcon} />
                  )}
                </button>
                <button
                  type="button"
                  aria-label={t('stage.composer.send')}
                  title={t('stage.composer.send')}
                  disabled={!canSend}
                  // Keep focus in the textarea: sending is not leaving the composer
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => controller.send()}
                  className={cn(
                    round,
                    'ml-auto',
                    canSend
                      ? 'bg-primary text-primary-foreground hover:bg-primary/90 cursor-pointer'
                      : 'cursor-not-allowed bg-accent-soft text-accent-text/50',
                  )}
                >
                  {isSendCooldown ? (
                    <Loader2 aria-hidden="true" className={cn(roundIcon, 'animate-spin')} />
                  ) : (
                    <Send aria-hidden="true" className={touch ? 'size-[18px]' : 'size-[15px]'} />
                  )}
                </button>
              </div>
            </Fragment>
          )}
        </div>
      </div>
    </div>
  );
}
