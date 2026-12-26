import { spawn } from 'child_process'
import { sanitizedEnv } from '../../util/env'
import { log } from '../../util/logger'
import { resolveUserPath } from '../../util/paths'
import type { Tool, ToolCallContext, ToolResult } from '../types'
import { backgroundHint, shellRun, timeoutHint } from './exec-shell'

const DEFAULT_TIMEOUT = 30000
/** How long a command gets to die politely after SIGTERM before it is SIGKILLed */
export const KILL_GRACE_MS = 5000
/**
 * Extra slack after the SIGKILL before we stop waiting for the process to report anything
 * and resolve regardless. A wedged grandchild can hold the stdio pipes open so `close`
 * never fires at all.
 */
export const HARD_DEADLINE_SLACK_MS = 2000

export const execTool: Tool = {
  definition: {
    name: 'execute_command',
    description:
      'Execute a shell command and return its output. Use with caution. ' +
      'A timeout kills everything the command started, background jobs included.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The shell command to execute',
        },
        working_dir: {
          type: 'string',
          description: 'The working directory for the command (defaults to cwd)',
        },
        timeout: {
          type: 'number',
          description: 'Timeout in milliseconds (default: 30000)',
        },
      },
      required: ['command'],
    },
  },

  /**
   * Three things have to hold for a hanging command not to hang the agent, and only the
   * first of them did:
   *
   *  1. a timeout that signals the command — SIGTERM at `timeout`;
   *  2. escalation, because SIGTERM is only a *request*. A command that traps it survives,
   *     so SIGKILL follows after a grace period;
   *  3. a hard deadline that settles this promise even if the process never reports back.
   *     `close` fires only once the stdio pipes are done, so a wedged grandchild holding
   *     stdout open means it never fires — the tool call would await forever, and with it
   *     whichever agent run is holding the session mutex.
   *
   * Signals go to the process GROUP, not the pid. The pid is the shell,
   * and signalling only that leaves `sleep 300 & wait`-shaped children alive still holding
   * the pipes — which is precisely the hang this is meant to end.
   */
  async execute(
    params: Record<string, unknown>,
    cwd: string,
    ctx?: ToolCallContext,
  ): Promise<ToolResult> {
    const command = params.command as string
    const workingDir = params.working_dir ? resolveUserPath(params.working_dir as string, cwd) : cwd
    const timeout = (params.timeout as number) ?? DEFAULT_TIMEOUT
    const abortSignal = ctx?.signal

    if (abortSignal?.aborted) {
      return { success: false, output: 'Command cancelled: the run was stopped' }
    }

    return new Promise((resolvePromise) => {
      let stdout = ''
      let stderr = ''
      let stopReason: 'timeout' | 'aborted' | null = null
      let settled = false
      const timers: ReturnType<typeof setTimeout>[] = []

      const groupKill = process.platform !== 'win32'
      const script = shellRun(command)
      const options = {
        cwd: workingDir,
        env: sanitizedEnv(),
        // Nothing will ever be written to a command's stdin: a program that reads it gets EOF.
        stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
        // Own process group, so one signal reaches the shell AND everything it started.
        detached: groupKill,
      }
      const proc = script
        ? spawn(script.file, script.args, options)
        : spawn(command, { ...options, shell: true })

      const clearTimers = () => {
        for (const t of timers) clearTimeout(t)
        timers.length = 0
      }

      const signal = (sig: NodeJS.Signals) => {
        if (proc.pid === undefined) return
        try {
          if (groupKill) process.kill(-proc.pid, sig)
          else proc.kill(sig)
        } catch {
          // already dead, or the group went away between the check and the signal
        }
      }

      const hints = [timeoutHint(command), backgroundHint(command)].filter(Boolean).join('\n\n')
      const stopped = (note: string): ToolResult => {
        if (stopReason === 'aborted') {
          const partial =
            stdout || stderr ? `\n\nPartial stdout:\n${stdout}\n\nPartial stderr:\n${stderr}` : ''
          return {
            success: false,
            output: `Command cancelled: the run was stopped${note}${partial}`,
          }
        }
        return {
          success: false,
          output:
            `Command timed out after ${timeout}ms${note}\n\n` +
            `Partial stdout:\n${stdout}\n\nPartial stderr:\n${stderr}` +
            (hints ? `\n\n${hints}` : ''),
        }
      }

      const onAbort = () => stop('aborted')

      const settle = (result: ToolResult) => {
        if (settled) return
        settled = true
        abortSignal?.removeEventListener('abort', onAbort)
        clearTimers()
        script?.cleanup()
        resolvePromise(result)
      }

      const stop = (reason: 'timeout' | 'aborted') => {
        if (settled || stopReason !== null) return
        stopReason = reason
        clearTimers()
        signal('SIGTERM')
        timers.push(
          setTimeout(() => {
            if (settled) return
            log.warn('tools', `Command ignored SIGTERM for ${KILL_GRACE_MS}ms; sending SIGKILL`)
            signal('SIGKILL')
          }, KILL_GRACE_MS),
        )
        timers.push(
          setTimeout(() => {
            if (settled) return
            log.warn('tools', 'Command never reported exit after SIGKILL; abandoning it')
            settle(stopped(' (killed; process never reported exit)'))
          }, KILL_GRACE_MS + HARD_DEADLINE_SLACK_MS),
        )
      }

      abortSignal?.addEventListener('abort', onAbort, { once: true })
      timers.push(setTimeout(() => stop('timeout'), timeout))

      proc.stdout.on('data', (data) => {
        stdout += data.toString()
      })

      proc.stderr.on('data', (data) => {
        stderr += data.toString()
      })

      proc.on('error', (error) => {
        settle({
          success: false,
          output: `Failed to execute command: ${error.message}`,
        })
      })

      proc.on('close', (code, sig) => {
        if (stopReason !== null) {
          settle(stopped(''))
          return
        }
        const output = stdout + (stderr ? `\n\nstderr:\n${stderr}` : '')
        if (code === 0) {
          settle({ success: true, output: output || 'Command completed with exit code 0' })
          return
        }
        // The model only sees `output`, never `success`: a failing command that printed
        // something (a deploy script that says "Done." and exits 3) must still say it failed.
        const status = code === null ? `killed by ${sig ?? 'signal'}` : `exit code ${code}`
        settle({
          success: false,
          output: output
            ? `${output.trimEnd()}\n\n[command failed: ${status}]`
            : `Command failed: ${status}`,
        })
      })
    })
  },
}
