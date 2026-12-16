import { describe, expect, it } from 'vitest';
import {
  findMentions,
  resolveAddressedAgentIds,
  splitMentions,
  type MentionRosterMember,
} from '@/lib/chat/agent-mention';

const roster: MentionRosterMember[] = [
  { id: 'teacher', role: 'teacher', names: ['Ms. Lin', '林老师'] },
  { id: 'mia', role: 'student', names: ['Mia', '小米'] },
  { id: 'ming', role: 'student', names: ['小明'] },
  { id: 'mingming', role: 'student', names: ['小明明'] },
];

describe('classroom mentions', () => {
  it('resolves localized and registry names in first-mention order', () => {
    expect(resolveAddressedAgentIds('@小米 and @Ms. Lin, then @Mia', roster)).toEqual([
      'mia',
      'teacher',
    ]);
  });

  it('chooses the longest matching name and ignores email addresses', () => {
    expect(resolveAddressedAgentIds('@小明明你觉得呢', roster)).toEqual(['mingming']);
    expect(resolveAddressedAgentIds('mail a@Mia.com or @Nobody', roster)).toEqual([]);
  });

  it('splits highlighted runs without changing the message text', () => {
    const text = '请问 @小米 和 @小明：为什么？';
    const runs = splitMentions(text, findMentions(text, roster));
    expect(runs).toEqual([
      { text: '请问 ' },
      { text: '@小米', mention: 'mia' },
      { text: ' 和 ' },
      { text: '@小明', mention: 'ming' },
      { text: '：为什么？' },
    ]);
    expect(runs.map((run) => run.text).join('')).toBe(text);
  });

  it('caps the routing hint at eight agents', () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      id: `student-${index}`,
      names: [`Student${index}`],
    }));
    expect(resolveAddressedAgentIds(many.map((member) => `@${member.names[0]}`).join(' '), many))
      .toHaveLength(8);
  });
});
