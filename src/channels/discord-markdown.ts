import { openFenceAfter } from './chunk'

/**
 * Translate standard GitHub-Flavored Markdown (plus LaTeX math and IDE `file://` links that
 * agent backends emit) into markup Discord actually renders cleanly:
 *
 * - Fenced code blocks (` ``` ` / `~~~`) and inline code spans pass through untouched.
 * - Markdown pipe tables become aligned monospace tables when narrow and link-free, or
 *   structured bullet lists when wide or containing clickable links (Discord does not render
 *   GFM tables).
 * - Deep headings (`####`–`######`, which Discord displays with literal `#`s) become bold lines.
 * - Standalone horizontal rules (`---`, `***`, `___`, which Discord displays literally) are
 *   collapsed to clean paragraph separation.
 * - Non-image `file://` links (`[label](file:///...)`, which Discord refuses to render as links)
 *   unwrap to `label`, while `![alt](file:///...)` image/video references stay intact for
 *   `discord-images.ts`.
 * - LaTeX math (`$$...$$`, `\[...\]`, `\(...\)`, and unambiguous inline `$...$`) converts to
 *   readable Unicode math without mangling currency (`$5 to $10`, `$5-$10`) or shell vars
 *   (`$HOME`, `$FOO/$BAR`), and escaped `\$` unescapes to `$`.
 * - Stray HTML `<br>`, `<sup>`, and `<sub>` tags convert to newlines and Unicode scripts
 *   without touching Discord mentions, channels, custom emoji, timestamps, or `<https://...>`.
 */

const MAX_MONO_TABLE_WIDTH = 56
const MAX_INLINE_ROW_CHARS = 75

const RULE_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const DEEP_HEADING_RE = /^ {0,3}#{4,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/
const TABLE_SEP_CELL_RE = /^:?-{1,}:?$/
const HTTP_LINK_RE = /\[[^\]]+\]\(<?https?:\/\//i

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '−': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  a: 'ᵃ',
  b: 'ᵇ',
  c: 'ᶜ',
  d: 'ᵈ',
  e: 'ᵉ',
  f: 'ᶠ',
  g: 'ᵍ',
  h: 'ʰ',
  i: 'ⁱ',
  j: 'ʲ',
  k: 'ᵏ',
  l: 'ˡ',
  m: 'ᵐ',
  n: 'ⁿ',
  o: 'ᵒ',
  p: 'ᵖ',
  r: 'ʳ',
  s: 'ˢ',
  t: 'ᵗ',
  u: 'ᵘ',
  v: 'ᵛ',
  w: 'ʷ',
  x: 'ˣ',
  y: 'ʸ',
  z: 'ᶻ',
}

const SUBSCRIPTS: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '−': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  h: 'ₕ',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  l: 'ₗ',
  m: 'ₘ',
  n: 'ₙ',
  o: 'ₒ',
  p: 'ₚ',
  r: 'ᵣ',
  s: 'ₛ',
  t: 'ₜ',
  u: 'ᵤ',
  v: 'ᵥ',
  x: 'ₓ',
}

const BLACKBOARD: Record<string, string> = {
  C: 'ℂ',
  E: '𝔼',
  F: '𝔽',
  H: 'ℍ',
  N: 'ℕ',
  P: 'ℙ',
  Q: 'ℚ',
  R: 'ℝ',
  Z: 'ℤ',
}

const LATEX_SYMBOLS: Record<string, string> = {
  // Greek lowercase
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'ϑ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  varpi: 'ϖ',
  rho: 'ρ',
  varrho: 'ϱ',
  sigma: 'σ',
  varsigma: 'ς',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  // Greek uppercase
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
  // Relations & operators
  le: '≤',
  leq: '≤',
  leqslant: '≤',
  ge: '≥',
  geq: '≥',
  geqslant: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  equiv: '≡',
  sim: '∼',
  simeq: '≃',
  cong: '≅',
  propto: '∝',
  ll: '≪',
  gg: '≫',
  times: '×',
  cdot: '·',
  cdots: '⋯',
  ldots: '…',
  dots: '…',
  pm: '±',
  mp: '∓',
  div: '÷',
  circ: '∘',
  oplus: '⊕',
  otimes: '⊗',
  wedge: '∧',
  land: '∧',
  vee: '∨',
  lor: '∨',
  neg: '¬',
  lnot: '¬',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  leftrightarrow: '↔',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  iff: '⇔',
  implies: '⇒',
  mapsto: '↦',
  in: '∈',
  notin: '∉',
  ni: '∋',
  subset: '⊂',
  subseteq: '⊆',
  supset: '⊃',
  supseteq: '⊇',
  cup: '∪',
  cap: '∩',
  setminus: '∖',
  emptyset: '∅',
  varnothing: '∅',
  forall: '∀',
  exists: '∃',
  nexists: '∄',
  infty: '∞',
  partial: '∂',
  nabla: '∇',
  sum: '∑',
  prod: '∏',
  int: '∫',
  perp: '⊥',
  parallel: '∥',
  mid: '∣',
  nmid: '∤',
  langle: '⟨',
  rangle: '⟩',
  lceil: '⌈',
  rceil: '⌉',
  lfloor: '⌊',
  rfloor: '⌋',
  ell: 'ℓ',
  star: '⋆',
  ast: '∗',
  dagger: '†',
  bullet: '•',
  prime: '′',
  // Standard functions / operators
  log: 'log',
  ln: 'ln',
  exp: 'exp',
  sin: 'sin',
  cos: 'cos',
  tan: 'tan',
  min: 'min',
  max: 'max',
  sup: 'sup',
  inf: 'inf',
  lim: 'lim',
  det: 'det',
  dim: 'dim',
  ker: 'ker',
  gcd: 'gcd',
  Pr: 'Pr',
  deg: 'deg',
  arg: 'arg',
  bmod: 'mod',
  pmod: 'mod',
  poly: 'poly',
  polylog: 'polylog',
  negl: 'negl',
}

function mapScript(text: string, table: Record<string, string>): string | undefined {
  let out = ''
  for (const ch of text) {
    const mapped = table[ch]
    if (!mapped) return undefined
    out += mapped
  }
  return out
}

function toSuperscript(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  return (
    mapScript(trimmed, SUPERSCRIPTS) ?? (trimmed.length === 1 ? `^${trimmed}` : `^(${trimmed})`)
  )
}

function toSubscript(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  return mapScript(trimmed, SUBSCRIPTS) ?? (trimmed.length === 1 ? `_${trimmed}` : `_(${trimmed})`)
}

/** Read a balanced `{...}` group starting at `start`, returning its content and index after `}`. */
function readBraceGroup(s: string, start: number): { content: string; end: number } | undefined {
  if (s[start] !== '{') return undefined
  let depth = 0
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\' && i + 1 < s.length) {
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return { content: s.slice(start + 1, i), end: i + 1 }
    }
  }
  return undefined
}

function needsFractionParens(part: string): boolean {
  const t = part.trim()
  if (t.length <= 1) return false
  if (t.startsWith('(') && t.endsWith(')')) return false
  return /[\s+\-−*/=<>≤≥]/.test(t)
}

/** Expand `\frac{a}{b}`, `\sqrt{x}`, `\text{...}`, `\mathbb{...}`, etc. with balanced braces. */
function expandLatexGroups(input: string): string {
  let out = ''
  let i = 0
  while (i < input.length) {
    if (input[i] === '\\') {
      const m = /^\\([A-Za-z]+)/.exec(input.slice(i))
      if (m?.[1]) {
        const cmd = m[1]
        let next = i + m[0].length
        while (next < input.length && input[next] === ' ') next++

        if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
          const num = readBraceGroup(input, next)
          if (num) {
            let afterNum = num.end
            while (afterNum < input.length && input[afterNum] === ' ') afterNum++
            const den = readBraceGroup(input, afterNum)
            if (den) {
              const a = latexToUnicode(num.content)
              const b = latexToUnicode(den.content)
              const aFmt = needsFractionParens(a) ? `(${a})` : a
              const bFmt = needsFractionParens(b) ? `(${b})` : b
              out += `${aFmt}/${bFmt}`
              i = den.end
              continue
            }
          }
        }

        if (cmd === 'sqrt') {
          const grp = readBraceGroup(input, next)
          if (grp) {
            const inner = latexToUnicode(grp.content)
            out += /^[A-Za-z0-9α-ωΑ-Ω]$/.test(inner) ? `√${inner}` : `√(${inner})`
            i = grp.end
            continue
          }
        }

        if (cmd === 'mathbb') {
          const grp = readBraceGroup(input, next)
          if (grp) {
            out += [...grp.content].map((c) => BLACKBOARD[c] ?? c).join('')
            i = grp.end
            continue
          }
        }

        if (
          cmd === 'text' ||
          cmd === 'textrm' ||
          cmd === 'textbf' ||
          cmd === 'textit' ||
          cmd === 'mathrm' ||
          cmd === 'mathbf' ||
          cmd === 'mathit' ||
          cmd === 'mathsf' ||
          cmd === 'mathtt' ||
          cmd === 'mathcal' ||
          cmd === 'operatorname'
        ) {
          const grp = readBraceGroup(input, next)
          if (grp) {
            out += grp.content
            i = grp.end
            continue
          }
        }
      }
    }
    out += input[i]
    i++
  }
  return out
}

/** Convert a LaTeX math expression into clean, Discord-readable Unicode text. */
export function latexToUnicode(raw: string): string {
  let s = expandLatexGroups(raw.trim())

  // Strip delimiter sizing commands and spacing commands.
  s = s
    .replace(
      /\\(?:left|right|bigl|bigr|Bigl|Bigr|biggl|biggr|Biggl|Biggr|big|Big|bigg|Bigg)\b/g,
      '',
    )
    .replace(/\\(?:quad|qquad)\b/g, ' ')
    .replace(/\\[,;:! ]/g, ' ')
    .replace(/\\\{/g, '{')
    .replace(/\\\}/g, '}')
    .replace(/\\\|/g, '‖')
    .replace(/\\([%#_&])/g, '$1')

  // Replace known LaTeX symbol and operator commands.
  s = s.replace(/\\([A-Za-z]+)/g, (full, cmd: string) => {
    const sym = LATEX_SYMBOLS[cmd]
    if (!sym) return full
    return sym
  })

  // Apply braced and single-character superscripts & subscripts.
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if ((ch === '^' || ch === '_') && i + 1 < s.length) {
      const convert = ch === '^' ? toSuperscript : toSubscript
      const grp = readBraceGroup(s, i + 1)
      if (grp) {
        out += convert(latexToUnicode(grp.content))
        i = grp.end - 1
        continue
      }
      const next = s[i + 1]
      if (next && /[A-Za-z0-9+\-−]/.test(next)) {
        out += convert(next)
        i++
        continue
      }
    }
    out += ch
  }

  return out
    .replace(/\{([^{}]+)\}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Match `[label](file://...)` starting at `start` (`text[start] === '['`), skipping over inline
 * code spans and one level of nested brackets inside `label`.
 */
function matchFileLink(text: string, start: number): { label: string; end: number } | undefined {
  let i = start + 1
  let depth = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '`') {
      const spanEnd = skipInlineCode(text, i)
      i = spanEnd > i ? spanEnd : i + 1
      continue
    }
    if (ch === '[') {
      depth++
      i++
      continue
    }
    if (ch === ']') {
      if (depth === 0) break
      depth--
      i++
      continue
    }
    i++
  }
  if (i >= text.length || text[i] !== ']') return undefined
  if (text[i + 1] !== '(') return undefined
  const afterParen = i + 2
  const rest = text.slice(afterParen)
  const urlMatch = /^(?:<file:\/\/[^>\s]+>|file:\/\/[^)\s]+)\)/.exec(rest)
  if (!urlMatch) return undefined
  return { label: text.slice(start + 1, i), end: afterParen + urlMatch[0].length }
}

/** If `text[start]` opens a valid inline code span, return the index just past its closing ticks. */
function skipInlineCode(text: string, start: number): number {
  let ticks = 0
  while (start + ticks < text.length && text[start + ticks] === '`') ticks++
  if (ticks === 0) return start
  let i = start + ticks
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') run++
      if (run === ticks) return i + run
      i += run
    } else {
      i++
    }
  }
  return start
}

const INLINE_DOLLAR_RE = /(?<![A-Za-z0-9\\$])\$(?!\s|\$)([^\n$]+?)(?<!\s|\\)\$(?![A-Za-z0-9$])/g
const INLINE_PAREN_MATH_RE = /\\\(([^\n]+?)\\\)/g
const INLINE_DISPLAY_DOLLAR_RE = /\$\$([^\n]+?)\$\$/g

function looksLikeCurrency(inner: string): boolean {
  const t = inner.trim()
  if (/^\d[\d,._]*$/.test(t)) return true
  if (/^\d[\d,._]*\s+[a-z]/i.test(t) && !/[\\^_=<>≤≥+\-*/]/.test(t)) return true
  return false
}

/** Transform a prose segment (guaranteed outside fenced blocks and inline code spans). */
function formatInlineProse(segment: string, inTableCell: boolean): string {
  let out = segment

  // Strip stray single-line HTML comments.
  out = out.replace(/<!--[\s\S]*?-->/g, '')

  // Convert <br>, <sup>, <sub> (leaves Discord mentions/timestamps/URLs untouched).
  out = out.replace(/<br\s*\/?>/gi, inTableCell ? ' / ' : '\n')
  out = out.replace(/<sup>([^<]+)<\/sup>/gi, (_m, inner: string) => toSuperscript(inner))
  out = out.replace(/<sub>([^<]+)<\/sub>/gi, (_m, inner: string) => toSubscript(inner))

  // Inline display math $$...$$, \(...\), and unambiguous $...$.
  out = out.replace(INLINE_DISPLAY_DOLLAR_RE, (_m, inner: string) => latexToUnicode(inner))
  out = out.replace(INLINE_PAREN_MATH_RE, (_m, inner: string) => latexToUnicode(inner))
  out = out.replace(INLINE_DOLLAR_RE, (full, inner: string) =>
    looksLikeCurrency(inner) ? full : latexToUnicode(inner),
  )

  // Unescape KaTeX-escaped dollar signs (`\$100` -> `$100`).
  out = out.replace(/\\\$/g, '$')

  return out
}

/** Format inline Discord markup on one line while preserving inline code spans verbatim. */
function formatInline(line: string, inTableCell = false): string {
  let out = ''
  let prose = ''
  const flush = () => {
    if (!prose) return
    out += formatInlineProse(prose, inTableCell)
    prose = ''
  }

  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === '`') {
      const end = skipInlineCode(line, i)
      if (end > i) {
        flush()
        out += line.slice(i, end)
        i = end
        continue
      }
    }
    if (ch === '[' && line[i - 1] !== '!') {
      const link = matchFileLink(line, i)
      if (link) {
        flush()
        out += formatInline(link.label, inTableCell)
        i = link.end
        continue
      }
    }
    prose += ch
    i++
  }
  flush()
  return out
}

/** Split a GFM table row into cells, respecting `\|` escapes and pipes inside inline code. */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)

  const cells: string[] = []
  let current = ''
  let i = 0
  while (i < trimmed.length) {
    const ch = trimmed[i]
    if (ch === '`') {
      const end = skipInlineCode(trimmed, i)
      if (end > i) {
        current += trimmed.slice(i, end)
        i = end
        continue
      }
    }
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 2
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      i++
      continue
    }
    current += ch
    i++
  }
  cells.push(current.trim())
  return cells
}

type Align = 'left' | 'right' | 'center'

function parseSeparator(line: string): Align[] | undefined {
  if (!line.includes('|')) return undefined
  const cells = splitTableRow(line)
  if (cells.length === 0) return undefined
  if (!cells.every((cell) => TABLE_SEP_CELL_RE.test(cell))) return undefined
  return cells.map((cell) => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

function stripMarkdownForMono(cell: string): string {
  return cell
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(?<![\w*])\*([^*]+)\*(?!\*)/g, '$1')
    .replace(/(?<![\w_])_([^_]+)_(?!_)/g, '$1')
}

function padCell(text: string, width: number, align: Align): string {
  const pad = Math.max(0, width - text.length)
  if (align === 'right') return `${' '.repeat(pad)}${text}`
  if (align === 'center') {
    const left = Math.floor(pad / 2)
    return `${' '.repeat(left)}${text}${' '.repeat(pad - left)}`
  }
  return `${text}${' '.repeat(pad)}`
}

function boldLead(cell: string): string {
  if (!cell) return ''
  // Already contains bold spans (e.g. `**Foo** (bar)` or `**Foo**`): leave as-is to avoid `****`.
  if (cell.includes('**')) return cell
  return `**${cell}**`
}

function renderTableForDiscord(headerLine: string, sepLine: string, bodyLines: string[]): string[] {
  const aligns = parseSeparator(sepLine)
  if (!aligns) return [headerLine, sepLine, ...bodyLines].map((l) => formatInline(l))

  const headers = splitTableRow(headerLine).map((c) => formatInline(c, true))
  const rows = bodyLines.map((line) => splitTableRow(line).map((c) => formatInline(c, true)))
  const cols = Math.max(headers.length, aligns.length, ...rows.map((r) => r.length))

  const normHeader = Array.from({ length: cols }, (_, i) => headers[i] ?? '')
  const normAlign: Align[] = Array.from({ length: cols }, (_, i) => aligns[i] ?? 'left')
  const normRows = rows.map((r) => Array.from({ length: cols }, (_, i) => r[i] ?? ''))

  const allCells = [normHeader, ...normRows]
  const hasHttpLink = allCells.some((r) => r.some((c) => HTTP_LINK_RE.test(c)))
  const monoRows = allCells.map((r) => r.map(stripMarkdownForMono))
  const widths = Array.from({ length: cols }, (_, col) =>
    Math.max(1, ...monoRows.map((r) => (r[col] ?? '').length)),
  )
  const monoWidth = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, cols - 1) * 3

  if (cols >= 2 && !hasHttpLink && monoWidth <= MAX_MONO_TABLE_WIDTH) {
    const fmtRow = (r: string[]) =>
      r.map((cell, col) => padCell(cell, widths[col] ?? 1, normAlign[col] ?? 'left')).join(' │ ')
    const divider = widths.map((w) => '─'.repeat(w)).join('─┼─')
    const out = ['```', fmtRow(monoRows[0] ?? []), divider]
    for (const r of monoRows.slice(1)) out.push(fmtRow(r))
    out.push('```')
    return out
  }

  // Wide or link-bearing tables become clean Discord bullet lists.
  const out: string[] = []
  for (const r of normRows) {
    const lead = r[0] ?? ''
    if (cols === 1) {
      if (lead) out.push(`- ${lead}`)
      continue
    }
    if (cols === 2) {
      const val = r[1] ?? ''
      if (lead && val) out.push(`- ${boldLead(lead)} — ${val}`)
      else if (lead) out.push(`- ${boldLead(lead)}`)
      else if (val) out.push(`- ${val}`)
      continue
    }
    const pairs = r
      .slice(1)
      .map((val, idx) => ({ key: stripMarkdownForMono(normHeader[idx + 1] ?? ''), val }))
      .filter((p) => p.val !== '')
    const inlineParts = pairs.map((p) => (p.key ? `**${p.key}:** ${p.val}` : p.val))
    const inlineRest = inlineParts.join(' · ')
    if (inlineParts.length === 0) {
      if (lead) out.push(`- ${boldLead(lead)}`)
    } else if (inlineRest.length <= MAX_INLINE_ROW_CHARS) {
      out.push(lead ? `- ${boldLead(lead)} — ${inlineRest}` : `- ${inlineRest}`)
    } else {
      if (lead) out.push(`- ${boldLead(lead)}`)
      for (const part of inlineParts) out.push(`  - ${part}`)
    }
  }
  return out
}

function formatDeepHeading(content: string): string {
  const formatted = formatInline(content)
  // Strip any inner `**` so wrapping the heading in `**...**` never creates broken `****`.
  const clean = formatted.replace(/\*\*/g, '')
  return `**${clean}**`
}

/**
 * Format markdown text for clean display on Discord. Safe to call on whole replies, streamed
 * paragraphs, slash-command answers, and outbound notices alike.
 */
export function formatDiscordMarkdown(text: string): string {
  if (!text) return text
  const lines = text.split('\n')
  const out: string[] = []
  let fence: ReturnType<typeof openFenceAfter>

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''

    if (fence) {
      out.push(line)
      fence = openFenceAfter(line, fence)
      continue
    }

    const nextFence = openFenceAfter(line, undefined)
    if (nextFence) {
      fence = nextFence
      out.push(line)
      continue
    }

    // Multi-line or single-line display math blocks (`$$...$$` or `\[...\]`).
    const trimmed = line.trim()
    if (trimmed === '$$' || trimmed === '\\[') {
      const closeToken = trimmed === '$$' ? '$$' : '\\]'
      let closeIdx = -1
      for (let j = i + 1; j < lines.length; j++) {
        if ((lines[j] ?? '').trim() === closeToken) {
          closeIdx = j
          break
        }
      }
      if (closeIdx !== -1) {
        const mathLines = lines
          .slice(i + 1, closeIdx)
          .map((l) => latexToUnicode(l))
          .filter(Boolean)
        for (const ml of mathLines) out.push(`> ${ml}`)
        i = closeIdx
        continue
      }
    }

    const singleDisplayDollar = /^\$\$(.+?)\$\$$/.exec(trimmed)
    if (singleDisplayDollar?.[1]) {
      out.push(`> ${latexToUnicode(singleDisplayDollar[1])}`)
      continue
    }
    const singleDisplayBracket = /^\\\[(.+?)\\\]$/.exec(trimmed)
    if (singleDisplayBracket?.[1]) {
      out.push(`> ${latexToUnicode(singleDisplayBracket[1])}`)
      continue
    }

    // GFM pipe tables: header row + separator row + 0..N body rows.
    const nextLine = lines[i + 1]
    if (line.includes('|') && nextLine !== undefined && parseSeparator(nextLine)) {
      const bodyLines: string[] = []
      let j = i + 2
      while (j < lines.length) {
        const candidate = lines[j] ?? ''
        if (!candidate.trim() || !candidate.includes('|') || openFenceAfter(candidate, undefined)) {
          break
        }
        bodyLines.push(candidate)
        j++
      }
      out.push(...renderTableForDiscord(line, nextLine, bodyLines))
      i = j - 1
      continue
    }

    // Standalone horizontal rules: drop and leave clean blank-line separation.
    if (RULE_RE.test(line)) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('')
      continue
    }

    // Deep headings (#### - ######): Discord only renders up to ###.
    const deepHeading = DEEP_HEADING_RE.exec(line)
    if (deepHeading?.[1]) {
      out.push(formatDeepHeading(deepHeading[1]))
      continue
    }

    out.push(formatInline(line))
  }

  // Collapse 3+ consecutive blank lines created by rule removal, without touching code blocks.
  const collapsed: string[] = []
  let collapseFence: ReturnType<typeof openFenceAfter>
  let blankRun = 0
  for (const line of out) {
    if (collapseFence) {
      blankRun = 0
      collapsed.push(line)
      collapseFence = openFenceAfter(line, collapseFence)
      continue
    }
    const opened = openFenceAfter(line, undefined)
    if (opened) {
      blankRun = 0
      collapseFence = opened
      collapsed.push(line)
      continue
    }
    if (line === '') {
      blankRun++
      if (blankRun <= 1) collapsed.push(line)
    } else {
      blankRun = 0
      collapsed.push(line)
    }
  }

  // Trim leading/trailing blank lines introduced when a rule sat at the very edge.
  while (collapsed[0] === '' && text.trimStart() !== '' && !text.startsWith('\n')) collapsed.shift()
  while (collapsed.at(-1) === '' && text.trimEnd() !== '' && !text.endsWith('\n')) collapsed.pop()

  return collapsed.join('\n')
}
