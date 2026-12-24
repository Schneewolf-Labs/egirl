import { splitKeepingFences } from './chunk'
import { type ButtonRow, buttonRow, workButtonId } from './discord-buttons'
import type { DiscordFile } from './discord-images'
import { formatDiscordMarkdown } from './discord-markdown'
import { STATUS_ICON } from './rich'
import type { RichCard } from './types'

/**
 * How a finished reply goes out on Discord: long code blocks and diffs as files (Discord shows
 * a preview, and a 300-line block would otherwise be split across messages mid-fence), the rest
 * as text chunks, and a Show work button on the last chunk when the turn used tools.
 */

/** A fenced block longer than this many lines goes out as a file. */
export const ATTACH_MIN_LINES = 40
/** Or this many characters: a block that would not fit one message intact. */
export const ATTACH_MIN_CHARS = 1500
const MAX_FILES = 10

export interface CodeFile {
  name: string
  content: string
  lines: number
}

const FENCE_RE = /^(`{3,})([^\n`]*)\n([\s\S]*?)\n\1[ \t]*$/gm

const EXT: Record<string, string> = {
  typescript: 'ts',
  javascript: 'js',
  python: 'py',
  rust: 'rs',
  golang: 'go',
  bash: 'sh',
  shell: 'sh',
  zsh: 'sh',
  console: 'txt',
  text: 'txt',
  plaintext: 'txt',
  markdown: 'md',
  yml: 'yaml',
}

function isDiff(lang: string, body: string): boolean {
  if (lang === 'diff' || lang === 'patch') return true
  if (lang) return false
  if (/^diff --git /m.test(body)) return true
  return /^--- /m.test(body) && /^\+\+\+ /m.test(body) && /^@@ /m.test(body)
}

function extensionFor(lang: string): string {
  const key = lang.toLowerCase()
  if (!key) return 'txt'
  if (EXT[key]) return EXT[key]
  return /^[a-z0-9]{1,6}$/.test(key) ? key : 'txt'
}

/**
 * Pull long fenced blocks and diffs out of `text` as files, each replaced by a one-line
 * reference ("📎 `changes.diff` · 120 lines"). Short blocks stay inline.
 */
export function extractAttachments(text: string): { text: string; files: CodeFile[] } {
  const files: CodeFile[] = []
  const used = new Map<string, number>()
  const out = text.replace(FENCE_RE, (block, _fence: string, info: string, body: string) => {
    const lang = info.trim().split(/\s+/)[0] ?? ''
    const lines = body.split('\n').length
    const diff = isDiff(lang, body)
    if (files.length >= MAX_FILES) return block
    if (!diff && lines <= ATTACH_MIN_LINES && body.length <= ATTACH_MIN_CHARS) return block
    const base = diff ? 'changes' : 'snippet'
    const ext = diff ? 'diff' : extensionFor(lang)
    const n = (used.get(`${base}.${ext}`) ?? 0) + 1
    used.set(`${base}.${ext}`, n)
    const name = n === 1 ? `${base}.${ext}` : `${base}-${n}.${ext}`
    files.push({ name, content: `${body}\n`, lines })
    return `📎 \`${name}\` · ${lines === 1 ? '1 line' : `${lines} lines`}`
  })
  return { text: out, files }
}

export interface ReplyPayload {
  content?: string
  files?: DiscordFile[]
  components?: ButtonRow[]
}

/**
 * The messages one reply goes out as. Each file rides on the chunk that names it; `images`
 * uploads a chunk's allowed markdown images (discord-images); `workId` puts Show work on the last.
 * A chunk left with nothing to send is skipped, so the result can be empty.
 */
export async function replyPayloads(
  text: string,
  opts: {
    maxLength: number
    workId?: string
    images: (chunk: string) => Promise<{ content?: string; files: DiscordFile[] }>
  },
): Promise<ReplyPayload[]> {
  const { text: body, files } = extractAttachments(formatDiscordMarkdown(text))
  const chunks = splitKeepingFences(body.trim() || '(empty response)', opts.maxLength)
  const unplaced = new Set(files)
  const payloads: ReplyPayload[] = []
  for (const [i, chunk] of chunks.entries()) {
    const isLast = i === chunks.length - 1
    const mine = files.filter((f) => unplaced.has(f) && (isLast || chunk.includes(`\`${f.name}\``)))
    for (const f of mine) unplaced.delete(f)
    const withImages = await opts.images(chunk)
    const attached: DiscordFile[] = [
      ...withImages.files,
      ...mine.map((f) => ({ attachment: Buffer.from(f.content), name: f.name })),
    ]
    // A chunk that was only a reference to an image that does not exist has nothing to send.
    if (!withImages.content && attached.length === 0) continue
    payloads.push({
      ...(withImages.content ? { content: withImages.content } : {}),
      ...(attached.length > 0 && { files: attached }),
    })
  }
  const last = payloads.at(-1)
  if (last && opts.workId) {
    last.components = [
      buttonRow([{ id: workButtonId(opts.workId), label: 'Show work', style: 'secondary' }]),
    ]
  }
  return payloads
}

/**
 * A card as a chat message: a bold lead, the text, then any link and a small footer. Discord
 * shows a card this way unless it carries fields, which are what an embed's layout is for.
 */
export function plainCardText(card: RichCard): string {
  const lines: string[] = []
  if (card.title) {
    const icon = card.status && card.status !== 'info' ? `${STATUS_ICON[card.status]} ` : ''
    lines.push(`**${icon}${card.title}**`)
  }
  if (card.text) lines.push(card.text)
  if (card.url) lines.push(card.url)
  if (card.footer) lines.push(`-# ${card.footer}`)
  return lines.join('\n').trim()
}
