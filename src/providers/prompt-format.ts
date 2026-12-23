import { log } from '../util/logger'
import { type ChatMessage, getTextContent } from './types'

/**
 * The messages as one prompt. Side work is almost always a system prompt and one user message;
 * anything longer (a transcript to summarize) is written out turn by turn, tool results too.
 */
export function toPrompt(messages: ChatMessage[]): { system: string; prompt: string } {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => getTextContent(m.content))
    .join('\n\n')
  const rest = messages.filter((m) => m.role !== 'system')
  if (rest.length === 1 && rest[0]?.role === 'user') {
    return { system, prompt: getTextContent(rest[0].content) }
  }
  if (rest.some((m) => typeof m.content !== 'string' && m.content.some((p) => p.type !== 'text'))) {
    log.debug('side-work', 'images in a side-work request are sent as text placeholders')
  }
  const prompt = rest
    .map((m) => {
      const text = getTextContent(m.content)
      if (m.role === 'tool') return `[tool result]\n${text}`
      const calls = m.tool_calls?.map((c) => `[called ${c.name}(${JSON.stringify(c.arguments)})]`)
      return `${m.role === 'user' ? 'User' : 'Assistant'}: ${[text, ...(calls ?? [])].filter(Boolean).join('\n')}`
    })
    .join('\n\n')
  return { system, prompt }
}
