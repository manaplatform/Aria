import type { ModelMessage } from 'ai';
import { z } from 'zod';

const desktopTools = new Set(['computer_observe', 'computer_act']);
const receipt = z.object({
  id: z.uuid(),
  status: z.string(),
  problem: z.object({ code: z.string(), message: z.string() }).optional(),
  data: z.object({ outcomes: z.array(z.object({ action: z.string(), status: z.string() })).optional() }).optional(),
});

/** Project completed local desktop exchanges for the next model call. Execution receipts remain in the engine. */
export function compactDesktopContext(messages: ModelMessage[], historicalMessages: number) {
  let retainedImage = false;
  let recentExchanges = 0;
  for (let index = messages.length - 1; index > historicalMessages; index--) {
    const result = messages[index];
    if (result.role !== 'tool') continue;
    let hasCurrentImage = false;
    for (let partIndex = result.content.length - 1; partIndex >= 0; partIndex--) {
      const part = result.content[partIndex];
      if (part.type !== 'tool-result' || part.output.type !== 'content' || !desktopTools.has(part.toolName)) continue;
      const text = part.output.value.find((item) => item.type === 'text');
      if (retainedImage && text) {
        result.content[partIndex] = { ...part, output: { type: 'text', value: text.text } };
      } else {
        retainedImage = true;
        hasCurrentImage = true;
      }
    }

    const assistant = messages[index - 1];
    if (assistant.role !== 'assistant' || !Array.isArray(assistant.content)) continue;
    if (assistant.content.some(({ type }) => type !== 'text' && type !== 'reasoning' && type !== 'tool-call')) continue;
    const calls = assistant.content.filter((part) => part.type === 'tool-call');
    if (!calls.length || calls.length !== result.content.length ||
      !calls.every((call) => !call.providerExecuted && desktopTools.has(call.toolName) &&
        result.content.some((part) => part.type === 'tool-result' &&
          part.toolName === call.toolName && part.toolCallId === call.toolCallId))) continue;
    if (++recentExchanges <= 2 || hasCurrentImage) continue;

    // Retire both halves of the tool exchange together. Keep step IDs usable for completion verification.
    const outcomes = result.content.flatMap((part) => {
      if (part.type !== 'tool-result' || part.output.type !== 'text') return [];
      try {
        const parsed = receipt.safeParse(JSON.parse(part.output.value));
        if (!parsed.success) return [];
        const { data, ...status } = parsed.data;
        return [{ tool: part.toolName, ...status, outcomes: data?.outcomes }];
      } catch {
        return [];
      }
    });
    if (outcomes.length !== calls.length) continue;
    const notes = assistant.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n').trim().slice(0, 1_000);
    messages.splice(index - 1, 2, {
      role: 'assistant',
      content: [`Earlier desktop operation receipts: ${JSON.stringify(outcomes)}`,
        ...(notes ? [`Earlier visual progress notes: ${notes}`] : [])].join('\n'),
    });
    index--;
  }
}
