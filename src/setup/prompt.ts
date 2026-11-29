import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { DIM, RESET } from '../ui/theme'

/** Setup's only contact with the terminal, so tests can answer for the user. */
export interface PromptIO {
  /** One line of input; empty means "take the default". */
  ask(question: string): Promise<string>
  /** Like ask, but typed characters are not echoed. */
  secret(question: string): Promise<string>
  print(line: string): void
}

/** `--yes` (or no TTY): every question takes its default, and the log shows which. */
export function autoIO(print: (line: string) => void): PromptIO {
  return {
    ask: async (question) => {
      print(`${question} ${DIM}(default)${RESET}`)
      return ''
    },
    secret: async () => '',
    print,
  }
}

function readLine(question: string, isMuted: boolean): Promise<string> {
  let isEchoing = true
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (isEchoing) process.stdout.write(chunk)
      callback()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: true })
  return new Promise((resolve) => {
    rl.question(`${question} `, (answer) => {
      rl.close()
      if (isMuted) process.stdout.write('\n')
      resolve(answer.trim())
    })
    // The question itself is written before this runs; from here on only keystrokes arrive.
    if (isMuted) isEchoing = false
  })
}

export function terminalIO(): PromptIO {
  return {
    ask: (question) => readLine(question, false),
    secret: (question) => readLine(question, true),
    print: (line) => console.log(line),
  }
}

export async function confirm(io: PromptIO, question: string, fallback: boolean): Promise<boolean> {
  const hint = fallback ? '[Y/n]' : '[y/N]'
  for (;;) {
    const answer = (await io.ask(`${question} ${hint}`)).toLowerCase()
    if (!answer) return fallback
    if (answer === 'y' || answer === 'yes') return true
    if (answer === 'n' || answer === 'no') return false
    io.print('  y or n')
  }
}

/** Pick one word from `options`; the default is shown in brackets: `[claude] / codex / none`. */
export async function choose<T extends string>(
  io: PromptIO,
  question: string,
  options: readonly T[],
  fallback: T,
): Promise<T> {
  const shown = options.map((option) => (option === fallback ? `[${option}]` : option)).join(' / ')
  for (;;) {
    const answer = (await io.ask(`${question} ${shown}`)).toLowerCase()
    if (!answer) return fallback
    const match = options.filter((option) => option.startsWith(answer))
    if (match.length === 1 && match[0]) return match[0]
    io.print(`  one of: ${options.join(', ')}`)
  }
}

/** A numbered list; returns the chosen index. `fallback` is zero-based. */
export async function pickNumber(
  io: PromptIO,
  question: string,
  items: string[],
  fallback: number,
): Promise<number> {
  items.forEach((item, index) => {
    io.print(`  ${index + 1}. ${item}`)
  })
  for (;;) {
    const answer = await io.ask(`${question} [${fallback + 1}]`)
    if (!answer) return fallback
    const n = Number(answer)
    if (Number.isInteger(n) && n >= 1 && n <= items.length) return n - 1
    io.print(`  a number from 1 to ${items.length}`)
  }
}
