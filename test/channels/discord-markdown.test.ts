import { describe, expect, test } from 'bun:test'
import { formatDiscordMarkdown, latexToUnicode } from '../../src/channels/discord-markdown'

describe('formatDiscordMarkdown', () => {
  describe('tables', () => {
    test('renders narrow link-free tables as aligned monospace blocks with column alignment', () => {
      const md = [
        '| Metric | Before | After |',
        '| --- | ---: | ---: |',
        '| Latency | 120ms | 45ms |',
        '| Memory | 2.4 GB | 1.1 GB |',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        [
          '```',
          'Metric  │ Before │  After',
          '────────┼────────┼───────',
          'Latency │  120ms │   45ms',
          'Memory  │ 2.4 GB │ 1.1 GB',
          '```',
        ].join('\n'),
      )
    })

    test('strips inline markdown from monospace table cells so asterisks do not show literally', () => {
      const md = ['| Key | Value |', '| --- | --- |', '| **Mode** | `fast` |'].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        ['```', 'Key  │ Value', '─────┼──────', 'Mode │ fast ', '```'].join('\n'),
      )
    })

    test('renders wide tables as structured bullet lists with sub-bullets for long rows', () => {
      const md = [
        '| Cluster | Scope | Scale | Key Artifacts |',
        '|---|---|---|---|',
        '| **Applied PQ** (`000001`–`000016`) | Implementations, benchmarks, ISA models, FIPS/RFC specs | 168,516 files / 2.10 GB | Rust/C/asm/Go libraries and Lean 4 proofs |',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        [
          '- **Applied PQ** (`000001`–`000016`)',
          '  - **Scope:** Implementations, benchmarks, ISA models, FIPS/RFC specs',
          '  - **Scale:** 168,516 files / 2.10 GB',
          '  - **Key Artifacts:** Rust/C/asm/Go libraries and Lean 4 proofs',
        ].join('\n'),
      )
    })

    test('renders tables with clickable web links as bullet lists instead of breaking links in code blocks', () => {
      const md = [
        '| PR | Status |',
        '|---|---|',
        '| [#74](https://github.com/org/repo/pull/74) | Ready |',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        '- **[#74](https://github.com/org/repo/pull/74)** — Ready',
      )
    })

    test('keeps short 3-column linked rows on one scannable bullet line', () => {
      const md = [
        '| PR | Status | Author |',
        '|---|---|---|',
        '| [#74](https://github.com/org/repo/pull/74) | Open | Oxana |',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        '- **[#74](https://github.com/org/repo/pull/74)** — **Status:** Open · **Author:** Oxana',
      )
    })

    test('handles escaped pipes and pipes inside inline code spans in table cells', () => {
      const md = ['| Expr | Meaning |', '| --- | --- |', '| `a | b` | bitwise or \\| union |'].join(
        '\n',
      )
      expect(formatDiscordMarkdown(md)).toBe(
        [
          '```',
          'Expr  │ Meaning           ',
          '──────┼───────────────────',
          'a | b │ bitwise or | union',
          '```',
        ].join('\n'),
      )
    })

    test('formats file:// links and LaTeX inside table cells', () => {
      const md = [
        '| File | Complexity |',
        '| --- | --- |',
        '| [`chunk.ts`](file:///repo/src/chunk.ts) | $O(n \\log n)$ |',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        [
          '```',
          'File     │ Complexity',
          '─────────┼───────────',
          'chunk.ts │ O(n log n)',
          '```',
        ].join('\n'),
      )
    })
  })

  describe('headings and horizontal rules', () => {
    test('converts H4-H6 headings to bold lines while keeping H1-H3 and Discord subtext', () => {
      const md = [
        '# H1',
        '## H2',
        '### H3',
        '#### H4 Section',
        '##### **Already Bold** Heading',
        '###### H6 #',
        '-# small footer',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        [
          '# H1',
          '## H2',
          '### H3',
          '**H4 Section**',
          '**Already Bold Heading**',
          '**H6**',
          '-# small footer',
        ].join('\n'),
      )
    })

    test('drops standalone horizontal rules and collapses redundant blank lines', () => {
      const md = ['Intro', '', '---', '', '### Section', '', '***', '', 'End', '___'].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(['Intro', '', '### Section', '', 'End'].join('\n'))
    })
  })

  describe('file:// links and images', () => {
    test('unwraps file:// links including backticked labels while preserving web links and images', () => {
      const md = [
        'See [chunk.ts](file:///home/user/repo/src/chunk.ts#L10-L20) and [`splitMessage`](file:///home/user/repo/src/chunk.ts#L5).',
        'Check **[`000014-standards`](file:///repo/README.md)** and [GitHub](https://github.com/org/repo).',
        'Keep ![chart](file:///home/user/ws/chart.png) and `[literal](file:///x)` untouched.',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        [
          'See chunk.ts and `splitMessage`.',
          'Check **`000014-standards`** and [GitHub](https://github.com/org/repo).',
          'Keep ![chart](file:///home/user/ws/chart.png) and `[literal](file:///x)` untouched.',
        ].join('\n'),
      )
    })
  })

  describe('LaTeX math and currency safety', () => {
    test('converts inline and display LaTeX to Unicode math', () => {
      expect(latexToUnicode('2^{167}')).toBe('2¹⁶⁷')
      expect(latexToUnicode('n (\\log n)^c')).toBe('n (log n)ᶜ')
      expect(latexToUnicode('\\omega \\le 2.372')).toBe('ω ≤ 2.372')
      expect(latexToUnicode('\\frac{a + b}{2}')).toBe('(a + b)/2')
      expect(latexToUnicode('\\sqrt{n + 1}')).toBe('√(n + 1)')
      expect(latexToUnicode('\\sum_{i=1}^{n} x_i^2')).toBe('∑ᵢ₌₁ⁿ xᵢ²')

      const md = [
        'Up to $2^{167}$ queries, with $\\omega \\le 2.372$ and \\(x \\in \\mathbb{R}\\).',
        '',
        '$$',
        'E = mc^2',
        '$$',
        '',
        '\\[\\alpha + \\beta \\neq 0\\]',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        ['Up to 2¹⁶⁷ queries, with ω ≤ 2.372 and x ∈ ℝ.', '', '> E = mc²', '', '> α + β ≠ 0'].join(
          '\n',
        ),
      )
    })

    test('never mangles currency, shell variables, or math inside code', () => {
      const md = [
        'It costs $5 to $10 (range $5-$10, or $100/$200), escaped \\$100.',
        'Env vars $HOME and $FOO/$BAR stay intact.',
        'Code span `$2^{167}$` and `\\$100` stay verbatim.',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        [
          'It costs $5 to $10 (range $5-$10, or $100/$200), escaped $100.',
          'Env vars $HOME and $FOO/$BAR stay intact.',
          'Code span `$2^{167}$` and `\\$100` stay verbatim.',
        ].join('\n'),
      )
    })
  })

  describe('HTML tags and Discord syntax preservation', () => {
    test('converts <br>, <sup>, <sub> without touching Discord mentions, timestamps, or URLs', () => {
      const md = [
        'Hey <@123456> check <#7890> <:wave:111> <t:1700000000:R> <https://example.com>',
        'Line 1<br>Line 2 and 2<sup>10</sup> + H<sub>2</sub>O<!-- comment -->',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(
        [
          'Hey <@123456> check <#7890> <:wave:111> <t:1700000000:R> <https://example.com>',
          'Line 1\nLine 2 and 2¹⁰ + H₂O',
        ].join('\n'),
      )
    })
  })

  describe('fenced code blocks', () => {
    test('leaves fenced code blocks completely untouched', () => {
      const md = [
        'Before',
        '```markdown',
        '#### Not converted',
        '---',
        '| A | B |',
        '| - | - |',
        '| 1 | 2 |',
        '[x](file:///tmp/x) $2^{10}$ <br>',
        '```',
        'After',
      ].join('\n')
      expect(formatDiscordMarkdown(md)).toBe(md)
    })
  })
})
