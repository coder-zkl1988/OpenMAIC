'use client';

import { useMemo, type RefCallback } from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { ChatSession } from '@/lib/types/chat';
import { ChatMessageRow, ChatSessionControls } from './chat-session';

interface SessionListProps {
  mobile?: boolean;
  sessions: ChatSession[];
  streamingSessionId?: string | null;
  streamingAsideId?: string | null;
  activeBubbleId?: string | null;
  quickReplyTarget?: {
    readonly sessionId: string;
    readonly messageId: string | null;
    readonly onHostChange: RefCallback<HTMLDivElement>;
  };
  onEndSession?: (sessionId: string) => void;
  onContinueSession?: (sessionId: string) => void;
}

type TranscriptEntry = { at: number; session: ChatSession } & (
  | { kind: 'topic' | 'controls' }
  | { kind: 'message'; message: ChatSession['messages'][number] }
);

function buildTranscript(sessions: ChatSession[]) {
  const entries: TranscriptEntry[] = [];
  for (const session of sessions) {
    let at = session.createdAt;
    if (session.type === 'discussion' && session.title) {
      entries.push({ kind: 'topic', at, session });
    }
    for (const message of session.messages) {
      // Older messages can lack timestamps. Keep their order within the conversation.
      at = Math.max(at, message.metadata?.createdAt ?? at);
      entries.push({ kind: 'message', at, session, message });
    }
    if (session.status === 'active' || session.status === 'soft-closing') {
      entries.push({ kind: 'controls', at, session });
    }
  }
  return entries.sort((a, b) => a.at - b.at);
}

export function SessionList({
  mobile = false,
  sessions,
  streamingSessionId,
  streamingAsideId,
  activeBubbleId,
  quickReplyTarget,
  onEndSession,
  onContinueSession,
}: SessionListProps) {
  const { t } = useI18n();
  const entries = useMemo(() => buildTranscript(sessions), [sessions]);
  return (
    <div role="log" aria-label={t('chat.tabs.chat')} className="flex flex-col gap-4">
      {entries.map((entry) => {
        const { session } = entry;
        const quickReply =
          quickReplyTarget?.sessionId === session.id ? quickReplyTarget : undefined;
        if (entry.kind === 'message') {
          const streaming = session.id === streamingSessionId || session.id === streamingAsideId;
          return (
            <ChatMessageRow
              key={`${session.id}/message/${entry.message.id}`}
              message={entry.message}
              agentIds={session.config.agentIds}
              isStreaming={streaming && session.messages.at(-1) === entry.message}
              highlighted={entry.message.id === activeBubbleId}
              mobile={mobile}
              quickReplyHostRef={
                quickReply?.messageId === entry.message.id ? quickReply.onHostChange : undefined
              }
            />
          );
        }
        if (entry.kind === 'topic') {
          return (
            <p key={`${session.id}/topic`} className="text-center text-xs text-fg-secondary">
              {session.title}
            </p>
          );
        }
        return onEndSession ? (
          <ChatSessionControls
            key={`${session.id}/controls`}
            session={session}
            quickReplyHostRef={quickReply?.messageId === null ? quickReply.onHostChange : undefined}
            onEndSession={onEndSession}
            onContinueSession={onContinueSession}
          />
        ) : null;
      })}
    </div>
  );
}
