import type { AgentTool } from '@earendil-works/pi-agent-core';
import { obj, str } from '@earendil-works/pi-schema';

export type Quota = { count: number; last?: number };
export const communicationNames = ['agent_notify', 'agent_ping'] as const;
const parameters = obj({ message: str({ minLength: 1, maxLength: 2048 }) });

export function communications(previous: Quota, now = Date.now) {
  const quota = { ...previous };
  let question: string | undefined;
  const tools: AgentTool<typeof parameters>[] = communicationNames.map(name => ({
    name, label: name, parameters, executionMode: 'sequential',
    description: name === 'agent_ping'
      ? 'Ask for help and end blocked. Include your question, progress and outstanding requirements.'
      : 'Send actionable information to the parent and continue. Five per assignment, at least 60 seconds apart.',
    async execute(_id, { message }) {
      if (!message.trim() || message.length > 2048 || question) throw Error('INVALID_MESSAGE');
      if (name === 'agent_ping') question = message;
      else {
        const time = now();
        if (quota.count >= 5 || (quota.last !== undefined && time - quota.last < 60_000)) throw Error('NOTIFICATION_LIMIT');
        quota.last = time;
        quota.count++;
      }
      return { content: [{ type: 'text', text: question ? 'Blocked pending help.' : 'Notification recorded.' }],
        details: { message }, terminate: Boolean(question) };
    },
  }));
  return { tools, get question() { return question; } };
}
