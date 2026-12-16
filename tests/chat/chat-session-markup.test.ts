import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SessionList } from '@/components/chat/session-list';
import type { ChatSession } from '@/lib/types/chat';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('classroom chat transcript', () => {
  it('preserves newlines in the shared message text wrapper', () => {
    const session: ChatSession = {
      id: 'session-1',
      type: 'qa',
      title: 'Q&A',
      status: 'active',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          parts: [{ type: 'text', text: 'first line\nsecond line' }],
          metadata: { originalRole: 'user', senderName: 'You' },
        },
      ],
      config: { agentIds: ['default-1'] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 1,
    };

    const html = renderToStaticMarkup(createElement(SessionList, { sessions: [session] }));

    expect(html).toContain('class="whitespace-pre-wrap break-words"');
    expect(html).toContain('first line\nsecond line');
  });

  it('interleaves questions and replies across sessions, including restored messages without timestamps', () => {
    const message = (
      id: string,
      role: 'user' | 'assistant',
      createdAt?: number,
    ): ChatSession['messages'][number] => ({
      id,
      role,
      parts: [{ type: 'text', text: id }],
      metadata: { createdAt },
    });
    const first: ChatSession = {
      id: 'first',
      type: 'qa',
      title: 'First Q&A card',
      status: 'completed',
      messages: [message('question', 'user'), message('teacher-reply', 'assistant', 4)],
      config: { agentIds: [] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 4,
    };
    const aside: ChatSession = {
      ...first,
      id: 'aside',
      title: 'Second Q&A card',
      createdAt: 2,
      messages: [message('follow-up', 'user', 2), message('classmate-reply', 'assistant', 3)],
    };
    const html = renderToStaticMarkup(createElement(SessionList, { sessions: [first, aside] }));
    expect(Array.from(html.matchAll(/data-message-id="([^"]+)"/g), (match) => match[1])).toEqual([
      'question',
      'follow-up',
      'classmate-reply',
      'teacher-reply',
    ]);
    expect(html.match(/data-chat-bubble="user"/g)).toHaveLength(2);
    expect(html).toContain('role="log"');
    expect(html).not.toContain('Q&amp;A card');
    expect(html).not.toContain('chat.ended');
  });

  it('renders the Native Child web calls as named icon-only markers alongside its text', () => {
    const session: ChatSession = {
      id: 'session',
      type: 'qa',
      title: 'Q&A',
      status: 'active',
      messages: [
        {
          id: 'answer',
          role: 'assistant',
          parts: [
            { type: 'action-web_search', actionName: 'web_search', state: 'result' },
            { type: 'action-fetch_url', actionName: 'fetch_url', state: 'result' },
            { type: 'text', text: 'The page describes the procedure.' },
          ] as unknown as ChatSession['messages'][number]['parts'],
          metadata: { agentId: 'teacher', originalRole: 'agent' },
        },
      ],
      config: { agentIds: ['teacher'] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const html = renderToStaticMarkup(createElement(SessionList, { sessions: [session] }));
    expect(html).toMatch(
      /title="Searched the web".*title="Read a web page".*The page describes the procedure\./,
    );
    expect(html).toContain('w-4 h-4 rounded-full border align-middle mr-0.5');
    expect(html).not.toContain('mx-1 rounded-full border');
    expect(html).not.toMatch(/>(Search|Read)</);
  });

  it('highlights a known classmate mention in the chat transcript', () => {
    const session: ChatSession = {
      id: 'mention-session',
      type: 'qa',
      title: 'Q&A',
      status: 'active',
      messages: [
        {
          id: 'question',
          role: 'user',
          parts: [{ type: 'text', text: '@Mia 你怎么看？' }],
          metadata: { originalRole: 'user', senderName: 'You' },
        },
      ],
      config: { agentIds: ['mia'] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const html = renderToStaticMarkup(createElement(SessionList, { sessions: [session] }));
    expect(html).toContain('data-mention="mia"');
    expect(html).toContain('@Mia');
  });

  it('renders separate stop and continue controls during soft-closing', () => {
    const session: ChatSession = {
      id: 'session-1',
      type: 'qa',
      title: 'Q&A',
      status: 'soft-closing',
      messages: [],
      config: { agentIds: ['default-1'] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 1,
      softCloseDeadline: Date.now() + 15_000,
    };

    const html = renderToStaticMarkup(
      createElement(SessionList, {
        sessions: [session],
        onEndSession: vi.fn(),
        onContinueSession: vi.fn(),
      }),
    );

    expect(html).toContain('chat.endQA');
    expect(html).toContain('chat.softClosing');
    expect(html).not.toContain('animate-ping');
  });

  it('collapses repeated whiteboard operations into counted chips', () => {
    const session: ChatSession = {
      id: 'whiteboard-session',
      type: 'qa',
      title: 'Q&A',
      status: 'active',
      messages: [
        {
          id: 'whiteboard-message',
          role: 'assistant',
          parts: [
            { type: 'action-wb_open', actionName: 'wb_open', state: 'result' },
            { type: 'action-wb_draw_text', actionName: 'wb_draw_text', state: 'result' },
            { type: 'action-wb_draw_text', actionName: 'wb_draw_text', state: 'result' },
            { type: 'action-wb_draw_text', actionName: 'wb_draw_text', state: 'result' },
          ] as unknown as ChatSession['messages'][number]['parts'],
          metadata: { agentId: 'teacher', originalRole: 'agent' },
        },
      ],
      config: { agentIds: ['teacher'] },
      toolCalls: [],
      pendingToolCalls: [],
      createdAt: 1,
      updatedAt: 1,
    };

    const html = renderToStaticMarkup(createElement(SessionList, { sessions: [session] }));
    expect(html).toContain('×3');
    expect(html).not.toContain('×1');
    expect((html.match(/>Text</g) ?? []).length).toBe(1);
  });
});
