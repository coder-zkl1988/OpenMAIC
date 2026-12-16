'use client';

import { memo, useMemo, type RefCallback } from 'react';
import type { ChatSession, ChatMessageMetadata } from '@/lib/types/chat';
import type { UIMessage } from 'ai';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/hooks/use-i18n';
import { ClassmateCard } from '@/components/classroom/interaction/classmate-card';
import { AvatarDisplay } from '@/components/ui/avatar-display';
import { CircleStop, MessageCircleMore } from 'lucide-react';
import { groupWhiteboardSteps, InlineActionTag, isWhiteboardAction } from './inline-action-tag';
import { useUserProfileStore } from '@/lib/store/user-profile';
import { useSoftCloseCountdown } from './use-soft-close-countdown';
import {
  findMentions,
  mentionRoster as buildMentionRoster,
  splitMentions,
  type MentionRosterMember,
} from '@/lib/chat/agent-mention';
import { useAgentRegistry } from '@/lib/orchestration/registry/store';

/** Extended message part type covering standard + custom action parts */
interface MessagePart {
  type: string;
  text?: string;
  _partId?: string;
  actionName?: string;
  state?: string;
}

const AVATARS = {
  teacher: '/avatars/teacher.png',
  user: '/avatars/user.png',
};

function MentionText({
  text,
  roster,
  isUser,
}: {
  text: string;
  roster: readonly MentionRosterMember[];
  isUser: boolean;
}) {
  const spans = findMentions(text, roster);
  if (spans.length === 0) return <>{text}</>;
  return (
    <>
      {splitMentions(text, spans).map((run, index) =>
        run.mention ? (
          <span
            key={`mention-${index}`}
            data-mention={run.mention}
            className={cn(
              'rounded-[4px] px-0.5 font-medium',
              isUser ? 'bg-primary-foreground/15 font-semibold' : 'bg-accent-soft text-accent-text',
            )}
          >
            {run.text}
          </span>
        ) : (
          <span key={`text-${index}`}>{run.text}</span>
        ),
      )}
    </>
  );
}

/**
 * MessageBubble — renders one message as a single chat bubble.
 *
 * Text is already paced by the StreamBuffer (30ms / 1 char) before it reaches
 * React state. No UI-layer animation is needed — we render parts directly.
 * Action badges only appear once the buffer's tick loop reaches them (after
 * all preceding text is fully revealed).
 */
const MessageBubble = memo(function MessageBubble({
  message,
  isUser,
  isTeacher,
  isLive,
  highlighted,
  mentionRoster,
}: {
  message: UIMessage<ChatMessageMetadata>;
  isUser: boolean;
  isTeacher: boolean;
  isLive: boolean;
  highlighted: boolean;
  mentionRoster: readonly MentionRosterMember[];
}) {
  const { t } = useI18n();
  const parts: MessagePart[] = (message.parts || []) as MessagePart[];
  const whiteboardChips = groupWhiteboardSteps(
    parts
      .filter((part) => part.type?.startsWith('action-'))
      .map((part) => ({
        actionName: part.actionName || part.type.replace('action-', ''),
        state: part.state || 'result',
      }))
      .filter(({ actionName }) => isWhiteboardAction(actionName)),
  );

  // ── Determine renderable content ──
  const hasContent = parts.some(
    (p: MessagePart) => (p.type === 'text' && p.text) || p.type?.startsWith('action-'),
  );

  // Loading dots (between agent_start and first text_delta)
  if (!hasContent && isLive) {
    return (
      <div className="flex gap-1.5 items-center py-1.5 px-1">
        <span
          className={cn(
            'w-1.5 h-1.5 rounded-full animate-pulse',
            isTeacher
              ? 'bg-purple-400/70 dark:bg-purple-500/70'
              : 'bg-indigo-400/70 dark:bg-indigo-500/70',
          )}
        />
        <span
          className={cn(
            'w-1.5 h-1.5 rounded-full animate-pulse',
            isTeacher
              ? 'bg-purple-400/70 dark:bg-purple-500/70'
              : 'bg-indigo-400/70 dark:bg-indigo-500/70',
          )}
          style={{ animationDelay: '200ms' }}
        />
        <span
          className={cn(
            'w-1.5 h-1.5 rounded-full animate-pulse',
            isTeacher
              ? 'bg-purple-400/70 dark:bg-purple-500/70'
              : 'bg-indigo-400/70 dark:bg-indigo-500/70',
          )}
          style={{ animationDelay: '400ms' }}
        />
      </div>
    );
  }

  if (!hasContent) return null;

  const lastTextIdx = parts.reduce(
    (acc: number, p: MessagePart, i: number) => (p.type === 'text' && p.text ? i : acc),
    -1,
  );

  return (
    <div
      data-chat-bubble={isUser ? 'user' : 'agent'}
      className={cn(
        'max-w-full rounded-2xl px-3 py-2 text-left text-[13px] leading-relaxed [overflow-wrap:anywhere]',
        isUser
          ? 'rounded-tr-sm bg-primary text-primary-foreground'
          : 'rounded-tl-sm bg-subtle text-fg',
        highlighted && 'ring-1 ring-accent-line',
      )}
    >
      <span className="whitespace-pre-wrap break-words">
        {parts.map((part: MessagePart, i: number) => {
          if (part.type === 'text' || part.type === 'step-start') {
            const text = part.type === 'text' ? part.text : '';
            if (!text) return null;

            const isLast = i === lastTextIdx;

            return (
              <span key={`${message.id}-${i}`}>
                <MentionText text={text} roster={mentionRoster} isUser={isUser} />
                {isLive && isLast && (
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-current opacity-50 animate-pulse ml-1 align-middle" />
                )}
                {message.metadata?.interrupted && isLast && !isLive && (
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-500 ml-1 align-middle" />
                )}
              </span>
            );
          }

          if (part.type?.startsWith('action-')) {
            const actionName = part.actionName || part.type.replace('action-', '');
            if (isWhiteboardAction(actionName)) return null;
            return (
              <InlineActionTag
                key={`${message.id}-action-${i}`}
                actionName={actionName}
                state={part.state || 'result'}
              />
            );
          }

          return null;
        })}
      </span>
      {whiteboardChips.length > 0 && (
        <div
          role="group"
          aria-label={t('chat.actionTag.group')}
          className="mt-1 flex flex-wrap gap-1"
        >
          {whiteboardChips.map((chip) => (
            <InlineActionTag
              key={`${message.id}-whiteboard-${chip.actionName}`}
              actionName={chip.actionName}
              state={chip.running ? 'running' : 'result'}
              count={chip.count}
            />
          ))}
        </div>
      )}
    </div>
  );
});

export const ChatMessageRow = memo(function ChatMessageRow({
  message,
  agentIds,
  isStreaming,
  highlighted,
  mobile,
  quickReplyHostRef,
}: {
  quickReplyHostRef?: RefCallback<HTMLDivElement>;
  message: ChatSession['messages'][number];
  agentIds: string[];
  isStreaming: boolean;
  highlighted: boolean;
  mobile: boolean;
}) {
  const { t } = useI18n();
  const agents = useAgentRegistry((state) => state.agents);
  const userAvatar = useUserProfileStore((s) => s.avatar);
  const mentionRoster = useMemo(
    () => buildMentionRoster(agentIds, (id) => agents[id] ?? { name: id, role: 'student' }, t),
    [agentIds, agents, t],
  );
  const { metadata } = message;
  const agentId = metadata?.agentId;
  const agent = agentId ? agents[agentId] : undefined;
  const isUser = message.role === 'user' || metadata?.originalRole === 'user';
  const nameKey = `settings.agentNames.${agentId}`;
  const translatedName = agentId ? t(nameKey) : nameKey;
  const name =
    translatedName !== nameKey
      ? translatedName
      : metadata?.senderName || agent?.name || (isUser ? t('common.you') : t('chat.unknown'));
  const avatar = isUser
    ? userAvatar || AVATARS.user
    : metadata?.senderAvatar || agent?.avatar || AVATARS.teacher;
  const avatarClass = 'size-7 shrink-0 overflow-hidden rounded-full bg-subtle ring-1 ring-line';

  return (
    <div
      data-message-id={message.id}
      data-active-message={highlighted || undefined}
      className={cn('flex items-start gap-2', isUser && 'flex-row-reverse')}
    >
      {agentId && !isUser ? (
        <ClassmateCard
          person={{ id: agentId, name, avatar }}
          triggerLabel={name}
          triggerClassName={avatarClass}
          compact={mobile}
        >
          <AvatarDisplay src={avatar} alt="" className="text-sm" />
        </ClassmateCard>
      ) : (
        <span className={avatarClass}>
          <AvatarDisplay src={avatar} alt="" className="text-sm" />
        </span>
      )}
      <div
        className={cn(
          'flex min-w-0 max-w-[85%] flex-col gap-1',
          isUser ? 'items-end' : 'items-start',
        )}
      >
        <span className="max-w-full truncate text-[11px] font-medium leading-tight text-fg-secondary">
          {name}
        </span>
        <MessageBubble
          message={message}
          isUser={isUser}
          isTeacher={metadata?.originalRole === 'teacher' || agent?.role === 'teacher'}
          isLive={isStreaming && !isUser}
          highlighted={highlighted}
          mentionRoster={mentionRoster}
        />
        {quickReplyHostRef && <div ref={quickReplyHostRef} className="mt-2 empty:hidden" />}
      </div>
    </div>
  );
});

export function ChatSessionControls({
  session,
  quickReplyHostRef,
  onEndSession,
  onContinueSession,
}: {
  session: ChatSession;
  quickReplyHostRef?: RefCallback<HTMLDivElement>;
  onEndSession: (sessionId: string) => void;
  onContinueSession?: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const remainingSeconds = useSoftCloseCountdown(session.softCloseDeadline);
  return (
    <>
      {quickReplyHostRef && <div ref={quickReplyHostRef} className="mt-2 px-2.5 empty:hidden" />}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <button
          data-session-end
          onClick={() => onEndSession(session.id)}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-fg-secondary hover:bg-subtle hover:text-fg"
        >
          <CircleStop className="size-3.5" />
          {session.type === 'discussion' ? t('chat.stopDiscussion') : t('chat.endQA')}
        </button>
        {session.status === 'soft-closing' && onContinueSession && (
          <button
            onClick={() => onContinueSession(session.id)}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-accent-soft px-2 text-[11px] font-medium text-accent-text"
          >
            <MessageCircleMore className="size-3.5" />
            {t('chat.softClosing')}
            {remainingSeconds !== undefined && (
              <span className="tabular-nums">{remainingSeconds}s</span>
            )}
          </button>
        )}
      </div>
    </>
  );
}
