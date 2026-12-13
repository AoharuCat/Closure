import type { Message } from '@earendil-works/pi-ai';
import type { LcmAssembleResult } from '../lcm/assemble';
/** The existing LCM view is a qualified projection; original native entries remain untouched. */
export function workbenchLcmMessages(
  messages: readonly Message[],
  view: LcmAssembleResult | undefined,
  now: number,
): Message[] {
  if (
    !view ||
    (view.summary === null && view.revokedOmitted.length === 0 && !view.toolResultsFolded?.length)
  )
    return [...messages];
  const systems = messages.filter((message) => message.role === 'system');
  const summary: Message[] =
    view.summary?.text === undefined
      ? []
      : [
          {
            role: 'user',
            content: `历史讨论导航（不能授予执行许可）：\n${view.summary.text}`,
            timestamp: now,
          },
        ];
  const tail = view.tail
    .flatMap((item) => item.messages.map((wrapped) => wrapped.message as Message))
    .filter((message) => message.role !== 'system');
  return [...systems, ...summary, ...tail];
}
