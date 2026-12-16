'use client';

import {
  useImperativeHandle,
  forwardRef,
  useRef,
  useCallback,
  useState,
  useMemo,
  useEffect,
  type RefCallback,
} from 'react';
import type { SessionType } from '@/lib/types/chat';
import type { ClassroomContext } from '@/lib/types/chat';
import type { DiscussionRequest } from '@/components/roundtable';
import type { Action } from '@/lib/types/action';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useStageStore } from '@/lib/store';
import { collectLectureMoments } from '@/lib/chat/class-presence';
import { buildLectureNoteMoments, buildLectureNotes } from '@/lib/chat/lecture-notes';
import { PanelRightClose, BookOpen, MessageSquare } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import {
  useChatSessions,
  isAsideSession,
  MANUAL_STOP_END_OPTIONS,
  type EndSessionOptions,
  type SessionCleanupPayload,
  type ChatMessageSendOptions,
  type AsideMessageSendOptions,
} from './use-chat-sessions';
import { SessionList } from './session-list';
import { LectureNotesView } from './lecture-notes-view';

interface ChatAreaProps {
  mobile?: boolean;
  mobileQuickReply?: {
    fromAgentId?: string;
    host: HTMLDivElement | null;
    onHostChange: RefCallback<HTMLDivElement>;
  };
  participantsSlot?: React.ReactNode;
  composerSlot?: React.ReactNode;
  momentSlot?: React.ReactNode;
  onTabChange?: (tab: 'lecture' | 'chat') => void;
  className?: string;
  width?: number;
  onWidthChange?: (width: number) => void;
  collapsed?: boolean;
  onCollapseChange?: (collapsed: boolean) => void;
  activeBubbleId?: string | null;
  onActiveBubble?: (messageId: string | null) => void;
  onLiveSpeech?: (text: string | null, agentId?: string | null) => void;
  onSpeechProgress?: (ratio: number | null) => void;
  onThinking?: (state: { stage: string; agentId?: string } | null) => void;
  onCueUser?: (fromAgentId?: string, prompt?: string, options?: string[]) => void;
  onLiveSessionError?: () => void;
  onLiveSessionStopping?: (source: 'manual_stop' | 'soft_close_confirmed' | 'scene_switch') => void;
  onSoftCloseSession?: (payload: SessionCleanupPayload) => void;
  onSoftClosingChange?: (softClosing: boolean, deadline?: number) => void;
  onStopSession?: (payload: SessionCleanupPayload) => void;
  onSegmentSealed?: (
    messageId: string,
    partId: string,
    fullText: string,
    agentId: string | null,
  ) => void;
  /** When provided and returns true, StreamBuffer holds on the current text item after reveal. */
  shouldHoldAfterReveal?: (
    messageId?: string,
    partId?: string,
  ) => { holding: boolean; segmentDone: number } | boolean;
  onAsideLiveSpeech?: (text: string | null, agentId?: string | null) => void;
  onAsideThinking?: (state: { stage: string; agentId?: string } | null) => void;
  onAsideStateChange?: (state: { sessionId: string | null; isStreaming: boolean }) => void;
  currentSceneId?: string | null;
  currentActionIndex?: number | null;
  canJumpToAction?: (sceneId: string, actionIndex: number) => boolean;
  onJumpToAction?: (sceneId: string, actionIndex: number) => void;
  classroomContext?: ClassroomContext;
}

export type SpeechSource = 'lecture' | 'reply' | 'question';

export interface ChatAreaRef {
  revealSpeech: (source: SpeechSource, text: string) => boolean;
  createSession: (type: SessionType, title: string) => Promise<string>;
  endSession: (sessionId: string, options?: EndSessionOptions) => Promise<void>;
  endActiveSession: (options?: EndSessionOptions) => Promise<void>;
  stopActiveSession: () => Promise<void>;
  continueActiveSoftClosingSession: () => boolean;
  softPauseActiveSession: () => Promise<void>;
  resumeActiveSession: () => Promise<void>;
  sendMessage: (content: string, options?: ChatMessageSendOptions) => Promise<void>;
  sendAsideMessage: (content: string, options: AsideMessageSendOptions) => Promise<void>;
  endAsideSession: () => Promise<void>;
  startDiscussion: (request: DiscussionRequest) => Promise<void>;
  startLecture: (sceneId: string) => Promise<string>;
  recordLectureMoment: ReturnType<typeof useChatSessions>['recordLectureMoment'];
  addLectureMessage: (sessionId: string, action: Action, actionIndex: number) => void;
  getIsStreaming: () => boolean;
  getActiveSessionType: () => string | null;
  getLectureMessageId: (sessionId: string) => string | null;
  pauseBuffer: (sessionId: string) => void;
  resumeBuffer: (sessionId: string) => void;
  pauseActiveLiveBuffer: () => boolean;
  resumeActiveLiveBuffer: () => void;
  switchToTab: (tab: 'lecture' | 'chat', options?: { followLatest?: boolean }) => void;
}

const DEFAULT_WIDTH = 340;
const MIN_WIDTH = 240;
const MAX_WIDTH = 560;

export const ChatArea = forwardRef<ChatAreaRef, ChatAreaProps>(
  (
    {
      mobile = false,
      mobileQuickReply,
      participantsSlot,
      composerSlot,
      momentSlot,
      onTabChange,
      className,
      width = DEFAULT_WIDTH,
      onWidthChange,
      collapsed = false,
      onCollapseChange,
      activeBubbleId,
      onActiveBubble,
      onLiveSpeech,
      onSpeechProgress,
      onThinking,
      onCueUser,
      onLiveSessionError,
      onLiveSessionStopping,
      onSoftCloseSession,
      onSoftClosingChange,
      onStopSession,
      onSegmentSealed,
      shouldHoldAfterReveal,
      onAsideLiveSpeech,
      onAsideThinking,
      onAsideStateChange,
      currentSceneId,
      currentActionIndex,
      canJumpToAction,
      onJumpToAction,
      classroomContext,
    },
    ref,
  ) => {
    const { t } = useI18n();
    const scenes = useStageStore((s) => s.scenes);
    const {
      sessions,
      activeSessionId,
      activeSessionType,
      isStreaming,
      createSession,
      endSession,
      endActiveSession,
      continueSoftClosingSession,
      confirmSoftClosingSession,
      softPauseActiveSession,
      resumeActiveSession,
      sendMessage,
      startDiscussion,
      startLecture,
      addLectureMessage,
      recordLectureMoment,
      getLectureMessageId,
      pauseBuffer,
      resumeBuffer,
      pauseActiveLiveBuffer,
      resumeActiveLiveBuffer,
      asideSessionId,
      isAsideStreaming,
      sendAsideMessage,
      endAsideSession,
    } = useChatSessions({
      classroomContext,
      onLiveSpeech,
      onSpeechProgress,
      onThinking,
      onCueUser,
      onActiveBubble,
      onLiveSessionError,
      onLiveSessionStopping,
      onSoftCloseSession,
      onStopSession,
      onSegmentSealed,
      shouldHoldAfterReveal,
      onAsideLiveSpeech,
      onAsideThinking,
    });

    const onAsideStateChangeRef = useRef(onAsideStateChange);
    useEffect(() => {
      onAsideStateChangeRef.current = onAsideStateChange;
    }, [onAsideStateChange]);
    useEffect(() => {
      onAsideStateChangeRef.current?.({
        sessionId: asideSessionId,
        isStreaming: isAsideStreaming,
      });
    }, [asideSessionId, isAsideStreaming]);

    const [activeTab, setActiveTab] = useState<'lecture' | 'chat'>(
      participantsSlot && !mobile ? 'chat' : 'lecture',
    );
    const [noteTarget, setNoteTarget] = useState<{ sceneId: string; actionIndex: number } | null>(
      null,
    );
    const [messageTarget, setMessageTarget] = useState<string | null>(null);
    const isDraggingRef = useRef(false);
    const [isDragging, setIsDragging] = useState(false);
    const chatScrollRef = useRef<HTMLDivElement>(null);
    const followReplies = useRef(true);
    const lastFollowPosition = useRef(0);
    const touchingChat = useRef(false);
    const scrollChatToBottom = useCallback(() => {
      const panel = chatScrollRef.current;
      if (panel) panel.scrollTop = panel.scrollHeight;
      lastFollowPosition.current = panel?.scrollTop ?? 0;
    }, []);

    // Derive lecture notes directly from scenes — updates reactively as scenes stream in.
    const lectureNotes = useMemo(() => buildLectureNotes(scenes), [scenes]);

    const moments = useMemo(
      () => buildLectureNoteMoments(scenes, collectLectureMoments(sessions)),
      [scenes, sessions],
    );
    // Filter out lecture sessions for the Chat tab
    const chatSessions = useMemo(() => sessions.filter((s) => s.type !== 'lecture'), [sessions]);
    const activeChatSession = mobileQuickReply
      ? chatSessions.find((session) => session.id === activeSessionId)
      : undefined;
    const activeMessages = activeChatSession?.messages;
    const currentAgentReplies = activeMessages
      ?.slice(activeMessages.findLastIndex((message) => message.role === 'user') + 1)
      .filter(
        (message) =>
          message.role === 'assistant' &&
          message.parts.some(
            (part) => (part.type === 'text' && part.text.trim()) || part.type.startsWith('action-'),
          ),
      );
    const fromAgentId = mobileQuickReply?.fromAgentId;
    const quickReplyMessageId =
      (fromAgentId
        ? currentAgentReplies?.findLast((message) => message.metadata?.agentId === fromAgentId)
        : currentAgentReplies?.at(-1)
      )?.id ?? null;
    const quickReplyHost = mobileQuickReply?.host;

    // Follow live replies only while the reader is at the bottom of the transcript.
    useEffect(() => {
      const panel = chatScrollRef.current;
      if (collapsed || activeTab !== 'chat' || messageTarget || !panel || !panel.clientHeight)
        return;
      // A scroll event can arrive after this render. Allow the browser to clamp
      // the previous position when the submitted reply buttons are removed.
      const bottom = Math.max(0, panel.scrollHeight - panel.clientHeight);
      if (panel.scrollTop < Math.min(lastFollowPosition.current, bottom) - 2) {
        followReplies.current = false;
      }
      if (followReplies.current && !touchingChat.current) {
        scrollChatToBottom();
      }
    }, [collapsed, activeTab, chatSessions, messageTarget, quickReplyHost, scrollChatToBottom]);

    useEffect(() => {
      if (activeTab === 'chat' && messageTarget) {
        chatScrollRef.current
          ?.querySelector('[data-active-message]')
          ?.scrollIntoView({ block: 'nearest' });
      }
    }, [activeTab, messageTarget]);

    // Whether there's an active discussion/QA session (for amber dot on Chat tab)
    const hasActiveChatSession = useMemo(
      () => chatSessions.some((s) => s.status === 'active'),
      [chatSessions],
    );

    const softClosingChatSession = useMemo(
      () => chatSessions.find((s) => s.status === 'soft-closing' && !isAsideSession(s)),
      [chatSessions],
    );

    useEffect(() => {
      onSoftClosingChange?.(
        Boolean(softClosingChatSession),
        softClosingChatSession?.softCloseDeadline,
      );
    }, [softClosingChatSession, onSoftClosingChange]);

    // Wrap endSession for QA/Discussion: also notify parent for engine cleanup
    const handleEndSession = useCallback(
      async (sessionId: string) => {
        const session = chatSessions.find((candidate) => candidate.id === sessionId);
        if (session && isAsideSession(session)) {
          if (session.id === asideSessionId) await endAsideSession();
          return;
        }
        if (session?.status === 'soft-closing') {
          const payload = await confirmSoftClosingSession(sessionId);
          if (payload) onStopSession?.(payload);
          return;
        }
        await endSession(sessionId, MANUAL_STOP_END_OPTIONS);
        onStopSession?.({ sessionId, source: 'manual_stop' });
      },
      [
        asideSessionId,
        chatSessions,
        confirmSoftClosingSession,
        endAsideSession,
        endSession,
        onStopSession,
      ],
    );

    const handleStopActiveSession = useCallback(async () => {
      const active = chatSessions.find(
        (session) =>
          (session.status === 'active' || session.status === 'soft-closing') &&
          !isAsideSession(session),
      );
      if (active) await handleEndSession(active.id);
    }, [chatSessions, handleEndSession]);

    const handleContinueActiveSoftClosingSession = useCallback((): boolean => {
      const softClosing = chatSessions.find((session) => session.status === 'soft-closing');
      return softClosing ? continueSoftClosingSession(softClosing.id) : false;
    }, [chatSessions, continueSoftClosingSession]);

    const switchToTab = useCallback(
      (tab: 'lecture' | 'chat', { followLatest = false }: { followLatest?: boolean } = {}) => {
        if (tab === 'chat' && (!mobile || followLatest)) {
          followReplies.current = true;
          scrollChatToBottom();
        }
        setNoteTarget(null);
        setMessageTarget(null);
        setActiveTab(tab);
        onTabChange?.(tab);
      },
      [mobile, onTabChange, scrollChatToBottom],
    );

    useImperativeHandle(ref, () => ({
      createSession,
      endSession,
      endActiveSession,
      stopActiveSession: handleStopActiveSession,
      continueActiveSoftClosingSession: handleContinueActiveSoftClosingSession,
      softPauseActiveSession,
      resumeActiveSession,
      sendMessage,
      sendAsideMessage,
      endAsideSession,
      startDiscussion,
      startLecture,
      addLectureMessage,
      recordLectureMoment,
      getIsStreaming: () => isStreaming,
      getActiveSessionType: () => activeSessionType,
      getLectureMessageId,
      pauseBuffer,
      resumeBuffer,
      pauseActiveLiveBuffer,
      resumeActiveLiveBuffer,
      switchToTab,
      revealSpeech(source, text) {
        if (source === 'lecture') {
          const note = lectureNotes.find((entry) => entry.sceneId === currentSceneId);
          const matches = note?.items.filter(
            (item) => item.kind === 'speech' && item.text === text,
          );
          const line =
            matches?.filter((item) => item.actionIndex <= (currentActionIndex ?? -1)).pop() ??
            matches?.[0];
          if (!note || !line) return false;
          switchToTab('lecture');
          setNoteTarget({ sceneId: note.sceneId, actionIndex: line.actionIndex });
          return true;
        }
        for (const session of [...chatSessions].reverse()) {
          const matches = [...session.messages]
            .reverse()
            .filter(
              (message) =>
                (message.role === 'user') === (source === 'question') &&
                message.parts.some((part) => part.type === 'text' && part.text.includes(text)),
            );
          const message = matches.find((item) => item.id === activeBubbleId) ?? matches[0];
          if (!message) continue;
          switchToTab('chat');
          setMessageTarget(message.id);
          return true;
        }
        return false;
      },
    }));

    // Drag-to-resize
    const handleDragStart = useCallback(
      (e: React.MouseEvent) => {
        e.preventDefault();
        isDraggingRef.current = true;
        setIsDragging(true);
        const startX = e.clientX;
        const startWidth = width;

        const handleMouseMove = (me: MouseEvent) => {
          const delta = startX - me.clientX;
          const newWidth = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + delta));
          onWidthChange?.(newWidth);
        };

        const handleMouseUp = () => {
          isDraggingRef.current = false;
          setIsDragging(false);
          document.removeEventListener('mousemove', handleMouseMove);
          document.removeEventListener('mouseup', handleMouseUp);
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
        };

        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
      },
      [width, onWidthChange],
    );

    const displayWidth = collapsed ? 0 : width;

    return (
      <div
        style={{
          width: mobile ? '100%' : displayWidth,
          transition: isDragging ? 'none' : 'width 0.3s ease',
        }}
        className={cn(
          'bg-white/80 dark:bg-gray-900/80 backdrop-blur-xl border-l border-gray-100 dark:border-gray-800 shadow-[-2px_0_24px_rgba(0,0,0,0.02)] flex flex-col shrink-0 z-20 relative overflow-visible',
          className,
        )}
      >
        {/* Drag handle */}
        {!mobile && !collapsed && (
          <div
            onMouseDown={handleDragStart}
            className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-50 group hover:bg-purple-400/30 dark:hover:bg-purple-600/30 active:bg-purple-500/40 dark:active:bg-purple-500/40 transition-colors"
          >
            <div className="absolute left-0.5 top-1/2 -translate-y-1/2 w-0.5 h-8 rounded-full bg-gray-300 dark:bg-gray-600 group-hover:bg-purple-400 dark:group-hover:bg-purple-500 transition-colors" />
          </div>
        )}

        <div className={cn('flex flex-col w-full h-full overflow-hidden', collapsed && 'hidden')}>
          <Tabs
            value={activeTab}
            onValueChange={(v) => switchToTab(v as 'lecture' | 'chat')}
            className="flex min-h-0 flex-1 flex-col gap-0"
          >
            {/* Tab header row */}
            <div className="h-10 flex items-center gap-1 shrink-0 mt-3 mb-1 px-3">
              <TabsList variant="line" className="h-full flex-1 w-0">
                <TabsTrigger value="lecture" className="text-xs gap-1 flex-1">
                  <BookOpen className="w-3.5 h-3.5" />
                  {t(mobile ? 'mobileClassroom.lecture' : 'chat.tabs.lecture')}
                </TabsTrigger>
                <TabsTrigger value="chat" className="text-xs gap-1 flex-1 relative">
                  <MessageSquare className="w-3.5 h-3.5" />
                  {t(mobile ? 'mobileClassroom.chat' : 'chat.tabs.chat')}
                  {/* Amber pulse dot when there's an active chat session and user is on Notes tab */}
                  {hasActiveChatSession && activeTab === 'lecture' && (
                    <span className="absolute -top-0.5 -right-0.5 flex h-2 w-2">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500" />
                    </span>
                  )}
                </TabsTrigger>
              </TabsList>

              {onCollapseChange && (
                <button
                  aria-label={t('chat.collapsePanel')}
                  onClick={() => onCollapseChange(true)}
                  className="w-7 h-7 shrink-0 rounded-lg flex items-center justify-center bg-gray-100/80 dark:bg-gray-800/80 text-gray-500 dark:text-gray-400 ring-1 ring-black/[0.04] dark:ring-white/[0.06] hover:bg-gray-200/90 dark:hover:bg-gray-700/90 hover:text-gray-700 dark:hover:text-gray-200 active:scale-90 transition-all duration-200"
                >
                  <PanelRightClose className="w-4 h-4" />
                </button>
              )}
            </div>

            {activeTab === 'chat' && participantsSlot}
            {momentSlot}
            {/* Notes Tab */}
            <TabsContent value="lecture" className="flex-1 overflow-hidden flex flex-col">
              <LectureNotesView
                mobile={mobile}
                notes={lectureNotes}
                moments={moments}
                describeAgent={(id) =>
                  classroomContext?.roster.find((a) => (id ? a.id === id : a.role === 'teacher'))
                }
                target={noteTarget}
                currentSceneId={currentSceneId}
                currentActionIndex={currentActionIndex}
                canJumpToAction={canJumpToAction}
                onJumpToAction={onJumpToAction}
              />
            </TabsContent>

            {/* Chat Tab */}
            <TabsContent value="chat" className="flex-1 overflow-hidden flex flex-col">
              <div
                ref={chatScrollRef}
                onScroll={({ currentTarget: el }) => {
                  if (el.scrollTop === lastFollowPosition.current) return;
                  followReplies.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 3;
                  lastFollowPosition.current = el.scrollTop;
                }}
                onTouchStart={() => {
                  touchingChat.current = true;
                }}
                onTouchEnd={() => {
                  touchingChat.current = false;
                }}
                onTouchCancel={() => {
                  touchingChat.current = false;
                }}
                className={cn(
                  'flex-1 overflow-y-auto overflow-x-hidden px-3 py-4 scrollbar-hide [overflow-anchor:none]',
                  mobile && 'overscroll-contain',
                )}
              >
                {chatSessions.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center text-center p-6 opacity-50">
                    <div className="w-12 h-12 bg-gray-100 dark:bg-gray-800 rounded-full flex items-center justify-center mb-3 text-gray-300 dark:text-gray-600">
                      <MessageSquare className="w-6 h-6" />
                    </div>
                    <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
                      {t('chat.noConversations')}
                    </p>
                    <p className="text-[10px] text-gray-400 dark:text-gray-500 mt-1">
                      {t('chat.startConversation')}
                    </p>
                  </div>
                ) : (
                  <SessionList
                    mobile={mobile}
                    sessions={chatSessions}
                    streamingSessionId={isStreaming ? activeSessionId : null}
                    streamingAsideId={isAsideStreaming ? asideSessionId : null}
                    activeBubbleId={messageTarget ?? activeBubbleId}
                    quickReplyTarget={
                      mobileQuickReply && activeChatSession
                        ? {
                            sessionId: activeChatSession.id,
                            messageId: quickReplyMessageId,
                            onHostChange: mobileQuickReply.onHostChange,
                          }
                        : undefined
                    }
                    onEndSession={handleEndSession}
                    onContinueSession={continueSoftClosingSession}
                  />
                )}
              </div>
            </TabsContent>
          </Tabs>
          {composerSlot && <div className="shrink-0 border-t border-line p-3">{composerSlot}</div>}
        </div>
      </div>
    );
  },
);

ChatArea.displayName = 'ChatArea';
