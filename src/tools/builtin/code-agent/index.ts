import { statSync } from 'fs'
import { homedir } from 'os'
import { resolveImageRefs } from '../../../agent/attachments'
import type { CodeAgentProvider } from '../../../config/schema'
import { HumanDecisionLog } from '../../../permissions/human-decisions'
import { log } from '../../../util/logger'
import { releaseDuring } from '../../lock'
import type { Tool, ToolCallContext, ToolResult } from '../../types'
import { captureGitBaseline, detectVerifyCommand, gitEvidence, runVerify } from './evidence'
import { resolveProviderChain, selectProviderChain, shouldFailover } from './failover'
import { parseResumeSession } from './timeout-report'
import type { CodeAgentBackend, CodeAgentConfig } from './types'
import { resolveWorkingDir } from './working-dir'
import { createWorkingDirLocks } from './working-dir-lock'

export type { CodeAgentConfig, CodeAgentProvider } from './types'

// Dispatch table. Backends are loaded on first use so heavy SDKs (@agentclientprotocol/sdk)
// never slow down startup. A new provider literal in CODE_AGENT_PROVIDERS makes this a compile
// error until its backend is wired in here.
const BACKENDS: Record<CodeAgentProvider, CodeAgentBackend> = {
  codex: async (...args) => (await import('./codex')).runCodexCodeAgent(...args),
  opencode: async (...args) => (await import('./opencode')).runOpencodeCodeAgent(...args),
  acp: async (...args) => (await import('./acp')).runAcpCodeAgent(...args),
  antigravity: async (...args) => (await import('./antigravity')).runAntigravityCodeAgent(...args),
}

/**
 * Create the code_agent tool backed by a code-specialized agent.
 * The egirl agent can use this tool to delegate complex coding tasks
 * (refactoring, multi-file edits, debugging) to a configured backend.
 */
export function createCodeAgentTool(config: CodeAgentConfig): Tool {
  const configuredProviders = resolveProviderChain(config.providers, config.provider, 'antigravity')
  const workingDirs = createWorkingDirLocks()
  return {
    definition: {
      name: 'code_agent',
      description: [
        'Delegate a coding task to the code agent.',
        'Use this for complex tasks that require multi-file edits, refactoring,',
        'debugging, running tests, or any task that benefits from deep codebase',
        'exploration. The agent has full access to the filesystem and can run commands.',
        "Provide a clear, specific task description. Returns the agent's final result,",
        'followed by what egirl found on disk afterwards (commits, changed files, and a bounded',
        "diff excerpt). The result is the agent's claim and the disk check is the evidence: if",
        'they disagree, believe the disk, and compare the diff against what you asked for.',
        "Pass verify with the repo's own test or lint command to have egirl run it afterwards;",
        'the call fails if that check fails, whatever the agent reported.',
        'If it times out, the result is a report of what the agent did and the state of the tree;',
        'read it, then call again with resume_session and a narrower instruction for the next step,',
        'or split the remaining work into smaller tasks. Do not just repeat the same task.',
        'A BLOCKED result names the obstacle. Check partial work first. For a denial, resume only with a permitted alternative. Never repeat or override a denial.',
        'If it pauses for approval, the result says how to allow (resume_session + approve) or refuse.',
        'When telling the user about this tool, refer to it as "the code agent", not "code_agent".',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: 'A clear description of the coding task to perform',
          },
          ...(configuredProviders.length > 1
            ? {
                provider: {
                  type: 'string',
                  enum: configuredProviders,
                  description:
                    `Which configured code agent backend to run (${configuredProviders.join(', ')}). ` +
                    `Defaults to ${configuredProviders[0]} (with failover to the remaining backends if it cannot start). ` +
                    'When specified explicitly, runs only that backend without failover.',
                },
              }
            : {}),
          images: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Images to show the agent: handles of attached images (img1, img2, ...) or image file ' +
              'paths. The agent cannot see your conversation, so pass any screenshot the task ' +
              "depends on. Defaults to the images attached to the user's current message.",
          },
          working_dir: {
            type: 'string',
            description:
              'Absolute path to the repository or directory the task refers to. Set this whenever ' +
              'the task concerns a specific project — without it the agent runs in the persona ' +
              'workspace, where the task usually makes no sense.',
          },
          verify: {
            type: 'string',
            description:
              'Shell command egirl runs in working_dir after the agent finishes, e.g. "bun test" ' +
              'or "npm run lint && npm test", or "auto" to auto-detect the repo test runner ' +
              '(Bun, npm, Cargo, Go, pytest, Make). Its exit code and output tail are appended to ' +
              'the result; a failing check fails the call.',
          },
          resume_session: {
            type: 'string',
            description:
              'Continue a previous code agent session instead of starting fresh — use the value ' +
              'given in a timeout report (e.g. "codex:<id>" or "antigravity:<id>"). The agent keeps ' +
              'its history and gets a fresh timeout; `task` is its next instruction, e.g. ' +
              '"continue: run only the unit tests and report the failures".',
          },
          approve: {
            type: 'string',
            description:
              'Approval id from a paused result, with its resume_session: the request it names is ' +
              'allowed once on this run. Only for ids the result says you may approve.',
          },
        },
        required: ['task'],
      },
    },

    async execute(
      params: Record<string, unknown>,
      cwd: string,
      ctx?: ToolCallContext,
    ): Promise<ToolResult> {
      const task = params.task as string
      const verify =
        typeof params.verify === 'string' && params.verify.trim() ? params.verify.trim() : undefined
      const { paths: images, missing } = Array.isArray(params.images)
        ? resolveImageRefs(params.images as string[], cwd, ctx?.sessionId)
        : { paths: ctx?.images ?? [], missing: [] }
      if (missing.length > 0) {
        return {
          success: false,
          output: `Could not find image(s): ${missing.join(', ')}. Pass handles like img1 or paths to existing image files.`,
        }
      }
      const { dir: workingDir, inferred } = resolveWorkingDir({
        explicit: params.working_dir as string | undefined,
        task,
        configured: config.workingDir,
        cwd,
        home: homedir(),
      })
      if (inferred) {
        log.info('code-agent', `Inferred working_dir from the task text: ${workingDir}`)
      }
      // Spawning an agent in a missing directory fails as ENOENT naming the agent's executable,
      // which reads as "the code agent is not installed". Say what is actually wrong.
      if (!statSync(workingDir, { throwIfNoEntry: false })?.isDirectory()) {
        return {
          success: false,
          output:
            `working_dir does not exist: ${workingDir}. Pass an existing directory` +
            (config.workingDir ? ` (the default is ${config.workingDir})` : '') +
            '; for a new project, create the directory first.',
        }
      }
      const requestedProvider = typeof params.provider === 'string' ? params.provider : undefined
      // A session belongs to the backend that created it: resume runs that one backend only, and
      // never fails over (another agent cannot continue it).
      const resume =
        typeof params.resume_session === 'string' && params.resume_session.trim()
          ? parseResumeSession(params.resume_session, Object.keys(BACKENDS))
          : undefined
      let chain: CodeAgentProvider[]
      if (resume) {
        const resumeProvider =
          (resume.provider as CodeAgentProvider | undefined) ??
          configuredProviders[0] ??
          'antigravity'
        if (requestedProvider?.trim() && requestedProvider.trim() !== resumeProvider) {
          return {
            success: false,
            output: `Cannot resume ${resumeProvider} session with provider "${requestedProvider.trim()}". Omit provider or pass "${resumeProvider}".`,
          }
        }
        chain = [resumeProvider]
        log.info('code-agent', `Resuming ${chain[0]} session ${resume.id}`)
      } else {
        const selection = selectProviderChain(configuredProviders, requestedProvider)
        if (!selection.ok) return { success: false, output: selection.error }
        chain = selection.chain
      }

      // An escalated permission request names the session it came from (GET /asks).
      let permissionSupervisor = config.permissionSupervisor?.forSession(ctx?.sessionId)
      const approve =
        typeof params.approve === 'string' && params.approve.trim() ? params.approve.trim() : ''
      if (approve) {
        if (!resume) {
          return {
            success: false,
            output: 'approve needs resume_session: pass the session the paused result named.',
          }
        }
        if (!permissionSupervisor) {
          return { success: false, output: 'approve has no effect: no permission supervisor.' }
        }
        const claim = permissionSupervisor.claimApproval(approve, `${chain[0]}:${resume.id}`)
        if (!claim.ok) return { success: false, output: claim.error }
        permissionSupervisor = permissionSupervisor.withGrant(claim.grant)
        log.info('code-agent', `Operator approved ${claim.grant.id} for this run`)
      }
      // What a human decided during the run, named in its result: the wait is otherwise invisible.
      const decisions = new HumanDecisionLog()
      permissionSupervisor = permissionSupervisor?.withDecisionLog(decisions)
      const noted = (result: ToolResult): ToolResult => {
        const line = decisions.summary()
        return line ? { ...result, output: `${result.output}\n\n${line}` } : result
      }

      log.info('code-agent', `Starting ${chain[0]} task`)
      log.debug('code-agent', `Working dir: ${workingDir}  providers: ${chain.join(' -> ')}`)
      if (images.length > 0) log.info('code-agent', `Attaching ${images.length} image(s)`)

      if (ctx?.signal?.aborted)
        return { success: false, output: 'Not started: the run was stopped.' }
      // Waiting on another session's agent in this tree is a pure wait too.
      const freeDir = await releaseDuring(ctx?.lock, () => workingDirs.lock(workingDir))
      try {
        const baseline = await captureGitBaseline(workingDir)
        const attempted: string[] = []
        let last: ToolResult | undefined
        for (const provider of chain) {
          const backend = BACKENDS[provider] ?? BACKENDS.antigravity
          const scoped = {
            ...config,
            provider,
            ...(permissionSupervisor && { permissionSupervisor }),
          }
          // The agent works in its own process for up to its deadline. Nothing egirl does
          // meanwhile (the permission supervisor's judgments and asks, progress events) touches
          // shared tool state, so other sessions keep the tools; the evidence and verify below
          // run with the lock taken back.
          const result = await releaseDuring(ctx?.lock, () =>
            backend(scoped, task, workingDir, images, {
              ...(resume && { resumeSession: resume.id }),
              ...(provider === 'codex' && {
                callerInstruction: ctx?.callerInstruction ?? ctx?.userText,
              }),
              ...(ctx?.onProgress && { onProgress: ctx.onProgress }),
              ...(ctx?.signal && { signal: ctx.signal }),
            }),
          )
          attempted.push(provider)
          last = result
          // Stopped by its caller (an interrupt, a halt): no failover, no verify, nothing more.
          if (ctx?.signal?.aborted) return noted(result)

          if (result.success) {
            // Say which provider answered when it was not the first choice, so a silent
            // degradation to a cheaper or weaker agent is visible in the transcript.
            const failover =
              attempted.length > 1 ? `\n\n[failed over: ${attempted.join(' -> ')}]` : ''
            const evidence = await gitEvidence(workingDir, baseline)
            const output = `${result.output}${failover}\n\n${evidence}`
            if (!verify) return noted({ ...result, output })
            const verifyCmd = verify === 'auto' ? detectVerifyCommand(workingDir) : verify
            if (!verifyCmd) {
              return noted({
                ...result,
                output: `${output}\n\n[Check: verify="auto" found no recognised test runner in ${workingDir}]`,
              })
            }
            log.info('code-agent', `Verifying: ${verifyCmd}`)
            const check = await runVerify(verifyCmd, workingDir)
            return noted({
              ...result,
              success: check.passed,
              output: `${output}\n\n${check.report}`,
            })
          }

          if (!shouldFailover(result)) return noted(result)

          log.warn('code-agent', `${provider} could not run the task; trying the next provider`)
        }

        return noted({
          success: false,
          output:
            `All configured code agents failed (${attempted.join(', ')}).\n\n` +
            `Last error:\n${last?.output ?? 'no output'}`,
        })
      } finally {
        freeDir()
      }
    },
  }
}
