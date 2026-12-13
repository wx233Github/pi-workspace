import type { AgentSession } from '@earendil-works/pi-coding-agent';

/** 将已创建的 Pi 会话接入应用运行时，保持 SDK 类型留在适配器内。 */
export function adaptPiSession(session: Pick<AgentSession, 'prompt' | 'abort'>) {
  return {
    prompt: (text: string) => session.prompt(text),
    abort: () => session.abort(),
  };
}
