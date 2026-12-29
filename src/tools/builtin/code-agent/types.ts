import type { CodeAgentProvider } from '../../../config/schema'
import type { MemoryManager } from '../../../memory'
import type { PermissionSupervisor } from '../../../permissions/supervisor'
import type { LLMProvider } from '../../../providers/types'
import type { ToolResult } from '../../types'

export type { CodeAgentProvider }

export interface CodeAgentConfig {
  provider?: CodeAgentProvider
  /** Ordered fallback chain. Takes precedence over `provider` when non-empty. */
  providers?: CodeAgentProvider[]
  permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'auto'
  model?: string
  workingDir: string
  maxTurns?: number
  /** Wall-clock cap for one run (default 30 min). */
  timeoutMs?: number
  /** Stop a run that has done nothing for this long (default 10 min; 0 = off). */
  idleTimeoutMs?: number
  /** Command and arguments for the `acp` provider's agent process. */
  acpCommand?: string[]
  /** The `antigravity` provider's agy_acp_server binary, and its GEMINI_HOME. */
  antigravityPath?: string
  antigravityHome?: string
  localProvider?: LLMProvider
  memory?: MemoryManager
  permissionSupervisor?: PermissionSupervisor
}

/**
 * The contract every code-agent backend implements. A new backend (claude,
 * codex, opencode, …) is a function with this signature plus a literal in
 * CODE_AGENT_PROVIDERS and an entry in the dispatch map in ./index.ts.
 */
export type CodeAgentBackend = (
  config: CodeAgentConfig,
  task: string,
  workingDir: string,
  /** Absolute paths of image files to show the agent along with the task. */
  images?: string[],
  options?: CodeAgentRunOptions,
) => Promise<ToolResult>

export interface CodeAgentRunOptions {
  callerInstruction?: string
  /**
   * Continue this backend session/thread (from a timeout report) instead of starting fresh; the
   * task becomes the next instruction. A backend that cannot resume returns a failure saying so.
   */
  resumeSession?: string
  /** Hears each thing the agent does ("Bash: bun test"), for the person watching. */
  onProgress?: (text: string) => void
  /**
   * The calling run's abort signal. When it fires (the run was interrupted, or the instance
   * halted) the agent is stopped the way a deadline stops it, and its process tree is killed.
   */
  signal?: AbortSignal
}
