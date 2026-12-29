import type { PermissionDecision, PermissionRequest } from '../../../permissions/supervisor'
import { VERSION } from '../../../version'
import type { ToolResult } from '../../types'
import { formatPausedResult } from './approval'
import {
  blockedReason,
  type CodexReview,
  type CodexRun,
  callerContext,
  commandFamily,
  commandPreview,
  completedAction,
  filePreview,
  reviewOutcome,
  safeError,
} from './codex-approval'
import type { CodexConnection, CodexEvents, RpcObject } from './codex-rpc'
import { connectCodex, object } from './codex-rpc'
import { deadlineLimits, startDeadline, stopReason } from './deadline'
import { ActionLog, actionText, formatTimeoutReport, progressSections } from './timeout-report'
import type { CodeAgentBackend, CodeAgentConfig, CodeAgentRunOptions } from './types'

/** Only explicit protocol completion can report success. */
export function codexTurnResult(
  turn: RpcObject,
  output: string,
  workingDir: string,
  progress?: { actions: ActionLog; lastMessage?: string },
): ToolResult {
  if (turn.status !== 'completed') {
    const error = String(object(turn.error).message ?? '').trim()
    const detail =
      turn.status === 'interrupted' ? error || 'cause unknown (no error from Codex).' : error
    const head = `Codex turn ${String(turn.status)}: ${detail}\n${output}`
    // An interrupted turn usually got somewhere first. Without this the operator saw an empty
    // failure, concluded nothing happened and ran the whole job again over finished files.
    const done = progress ? progressSections(progress.actions, progress.lastMessage) : []
    if (!done.length) return { success: false, output: head }
    return {
      success: false,
      output: [
        head.trimEnd(),
        ...done,
        'Its work may be partly or fully done: check the files before running it again.',
      ].join('\n\n'),
    }
  }
  if (!output.trim())
    return {
      success: false,
      output: `Codex completed without a final response in ${workingDir}. Check working_dir and the task result.`,
    }
  return { success: true, output }
}

/** The turn's input: the task text, then each image as a local file Codex reads itself. */
export function codexInput(task: string, images: string[]): RpcObject[] {
  return [
    { type: 'text', text: task, text_elements: [] },
    ...images.map((path) => ({ type: 'localImage', path })),
  ]
}

export async function runCodexSession(
  config: CodeAgentConfig,
  task: string,
  workingDir: string,
  images: string[] = [],
  connect: (cwd: string, events: CodexEvents) => CodexConnection = connectCodex,
  runOptions: CodeAgentRunOptions = {},
): Promise<ToolResult> {
  if (runOptions.signal?.aborted)
    return {
      success: false,
      output: 'Not started: the run was stopped.',
      codex: { status: 'cancelled', actions: 0, reviews: [] },
    }
  const started = Date.now()
  const limits = deadlineLimits(config)
  const approvals = new AbortController()
  const actions = new ActionLog((action) => runOptions.onProgress?.(actionText(action)))
  let lastText = ''
  let connection: CodexConnection | undefined
  let threadId: string | undefined
  let turnId: string | undefined
  let output = ''
  let requestCount = 0
  const reviews: CodexReview[] = []
  const recent: string[] = []
  let blocked: CodexReview | undefined
  let paused: string | undefined
  let drain: ReturnType<typeof setTimeout> | undefined
  let settled = false
  let completed = false
  let finish: (result: ToolResult) => void = () => {}
  const result = new Promise<ToolResult>((resolve) => {
    finish = (value) => {
      if (!settled) {
        settled = true
        resolve(value)
      }
    }
  })
  const fail = (error: Error): void =>
    finish(
      blocked
        ? blockedResult()
        : {
            success: false,
            output: `Code agent error: ${error.message}\n${output}`,
          },
    )
  // Settle synchronously. A late approval or completion must not win while git builds the report.
  const stopped: ToolResult = { success: false, output: '' }
  const deadline = startDeadline(
    limits,
    () => {
      finish(blocked && deadline.expired !== 'aborted' ? blockedResult() : stopped)
    },
    runOptions.signal,
  )
  const matches = (params: RpcObject): boolean =>
    threadId !== undefined &&
    params.threadId === threadId &&
    (turnId === undefined || params.turnId === turnId)
  try {
    connection = connect(workingDir, {
      failure: fail,
      notification(method, params) {
        if (settled || !threadId || params.threadId !== threadId) return
        if (method === 'turn/started' || method === 'turn/completed') {
          const id = object(params.turn).id
          if (typeof id !== 'string' || (turnId && turnId !== id)) return
          turnId = id
        } else if (params.turnId !== undefined && !matches(params)) return
        deadline.touch()
        if (method === 'item/started' && matches(params)) recordAction(object(params.item))
        if (method === 'item/completed' && matches(params)) {
          const item = object(params.item)
          const action = completedAction(item)
          if (action) {
            recent.push(action)
            if (recent.length > 5) recent.shift()
          }
          if (item.type === 'agentMessage' && typeof item.text === 'string') lastText = item.text
          if (
            item.type === 'agentMessage' &&
            item.phase !== 'commentary' &&
            typeof item.text === 'string'
          ) {
            output = item.text.slice(-100000)
          }
        }
        if (method === 'turn/completed') {
          const turn = object(params.turn)
          completed = true
          finish(
            blocked
              ? blockedResult(turn)
              : codexTurnResult(turn, output, workingDir, { actions, lastMessage: lastText }),
          )
        }
      },
      async request(id, method, params) {
        if (settled || blocked) return
        const approval =
          method === 'item/commandExecution/requestApproval' ||
          method === 'item/fileChange/requestApproval'
        if (!approval || !turnId || !matches(params)) {
          connection?.reject(id, `Unsupported Codex request: ${method}`)
          const questions =
            method === 'item/tool/requestUserInput' ? JSON.stringify(params.questions) : ''
          fail(new Error(`Codex needs user input: ${method}\n${questions}`))
          return
        }
        const offered = Array.isArray(params.availableDecisions)
          ? params.availableDecisions
          : ['accept', 'decline']
        const denial = offered.includes('decline') ? 'decline' : 'cancel'
        const review: CodexReview = {
          request: ++requestCount,
          action:
            method === 'item/commandExecution/requestApproval'
              ? `command execution (${commandFamily(params.command)})`
              : 'file change',
          source: 'supervisor',
          outcome: 'pending',
          reply: 'none',
        }
        reviews.push(review)
        if (reviews.length > 6) reviews.shift()
        const supervisor = config.permissionSupervisor
        if (!supervisor || config.permissionMode === 'plan') {
          review.source = supervisor ? 'plan' : 'missing_supervisor'
          review.outcome = supervisor ? 'policy_denied' : 'needs_approval'
          review.reply = denial
          block(review)
          connection?.respond(id, { decision: denial })
          if (denial === 'decline') finish(blockedResult())
          return
        }
        const request: PermissionRequest = {
          backend: 'codex',
          kind: 'permission',
          originalTask: task,
          callerInstruction: callerContext(runOptions.callerInstruction),
          safeLabel: `request #${review.request} ${review.action}`,
          workingDir,
          promptText: JSON.stringify(params),
          toolName: method,
          toolInput: params,
          options: [
            { id: 'accept', label: 'Allow this action once' },
            { id: denial, label: 'Deny this action' },
          ],
          recentContext: recent.join('\n'),
        }
        let decision: PermissionDecision
        try {
          decision = await supervisor.decide(request, {
            signal: approvals.signal,
            onHumanWait(isWaiting) {
              if (settled || blocked) return
              if (isWaiting) deadline.pause()
              else deadline.resume()
            },
          })
        } catch {
          if (settled || blocked) return
          review.outcome = 'evaluation_failed'
          block(review)
          finish(blockedResult())
          return
        }
        if (settled || blocked) return
        const allow =
          offered.includes('accept') &&
          (decision.action === 'allow' ||
            (decision.action === 'choose' && decision.optionId === 'accept'))
        review.source = decision.source ?? 'supervisor'
        review.outcome = reviewOutcome(decision, allow)
        review.reply = allow ? 'accept' : denial
        if (decision.action === 'ask_user' && offered.includes('accept')) {
          paused = formatPausedResult({
            escalation: { request, decision },
            provider: 'codex',
            sessionId: threadId,
            supervisor,
          })
        }
        if (review.reply === 'cancel' || paused) block(review)
        connection?.respond(id, { decision: review.reply })
        if (paused && review.reply === 'decline') finish(blockedResult())
      },
    })
    const rpc = connection
    // Keep initialization under the same deadline as the turn itself.
    void (async () => {
      await rpc.request('initialize', {
        clientInfo: { name: 'egirl', version: VERSION },
        capabilities: {},
      })
      if (settled) return
      rpc.notify('initialized', {})
      const threadParams = {
        cwd: workingDir,
        developerInstructions:
          'You are the coding executor invoked by egirl through its code_agent tool. ' +
          'Perform the assigned coding task directly using your available editing and command tools. ' +
          'Instructions in the operator workspace to delegate to code_agent describe your caller; ' +
          'you are already that delegated code agent. Do not delegate this task back to code_agent. ' +
          'Follow the target project conventions and report actual changes and verification results.',
        ...(config.model ? { model: config.model } : {}),
        approvalPolicy: config.permissionMode === 'bypassPermissions' ? 'never' : 'on-request',
        approvalsReviewer: 'user',
        sandbox:
          config.permissionMode === 'plan'
            ? 'read-only'
            : config.permissionMode === 'bypassPermissions'
              ? 'danger-full-access'
              : 'workspace-write',
      }
      // Persisted (not ephemeral) so a timed-out thread can be resumed with thread/resume.
      const thread = runOptions.resumeSession
        ? await rpc.request('thread/resume', {
            ...threadParams,
            threadId: runOptions.resumeSession,
            excludeTurns: true,
          })
        : await rpc.request('thread/start', { ...threadParams, ephemeral: false })
      if (settled) return
      const id = object(thread.thread).id
      if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id))
        throw new Error('Codex returned no valid thread ID')
      threadId = id
      const startedTurn = await rpc.request('turn/start', {
        threadId,
        input: codexInput(task, images),
      })
      if (!turnId && typeof object(startedTurn.turn).id === 'string') {
        turnId = object(startedTurn.turn).id as string
      }
    })().catch(fail)
    return await result
  } catch (error) {
    fail(error instanceof Error ? error : new Error(String(error)))
    return await result
  } finally {
    clearTimeout(drain)
    deadline.clear()
    approvals.abort()
    await connection?.close(!completed)
    const value = await result
    if (value === stopped) {
      value.output = await formatTimeoutReport({
        provider: 'codex',
        timeoutMs: deadline.elapsedMs,
        aborted: deadline.expired === 'aborted',
        reason: stopReason(deadline, limits),
        workingDir,
        actions,
        lastMessage: reviews.length ? undefined : output || lastText,
        sessionId: threadId,
      })
    }
    let status: CodexRun['status'] = value.success ? 'completed' : 'failed'
    if (blocked) status = paused ? 'paused' : 'blocked'
    if (value === stopped) status = deadline.expired === 'aborted' ? 'cancelled' : 'timed_out'
    for (const review of reviews) {
      if (review.outcome !== 'pending') continue
      if (status === 'cancelled' || status === 'timed_out') {
        review.source = status === 'cancelled' ? 'caller' : 'deadline'
        review.outcome = status
      } else review.outcome = 'withdrawn'
    }
    value.codex = {
      status,
      ...(threadId && { resumeSession: `codex:${threadId}` }),
      actions: actions.total,
      reviews,
    }
    const thread = threadId ? ` | thread: ${threadId}` : ''
    value.output += `\n\n[code_agent: codex app-server | ${((Date.now() - started) / 1000).toFixed(1)}s${thread}]`
  }

  // Let Codex persist the declined item and terminal turn before closing a resumable thread.
  function block(review: CodexReview): void {
    blocked = review
    // Concurrent callbacks may have evicted the request whose answer stopped this turn.
    if (!reviews.includes(review)) {
      reviews.shift()
      reviews.push(review)
    }
    approvals.abort()
    drain = setTimeout(() => finish(blockedResult()), 3000)
  }

  function blockedResult(turn?: RpcObject): ToolResult {
    if (!blocked) throw new Error('Missing Codex review')
    const details = [
      `BLOCKED [${blocked.outcome}] request #${blocked.request} ${blocked.action} (${blocked.source}).`,
      paused || blockedReason(blocked),
      blocked.reply === 'cancel' &&
        'egirl sent "cancel" because Codex offered no "decline" option.',
      blocked.reply === 'none' && 'Permission supervisor unavailable. No approval was sent.',
      turn && safeError(object(turn.error).message),
      ...progressSections(actions),
      paused
        ? 'Check partial work before continuing.'
        : 'Check partial work first. Do not repeat the refused action or replay previous steps.',
      !paused &&
        `For a permitted alternative, use resume_session="codex:${threadId}" with new instructions.`,
    ]
    return { success: false, output: details.filter(Boolean).join('\n') }
  }

  function recordAction(item: RpcObject): void {
    if (item.type === 'commandExecution') actions.add('command', commandPreview(item.command))
    else if (item.type === 'fileChange' && Array.isArray(item.changes))
      actions.add('edit', item.changes.map((change) => filePreview(object(change).path)).join(', '))
    else if (
      item.type === 'mcpToolCall' ||
      item.type === 'dynamicToolCall' ||
      item.type === 'webSearch'
    )
      actions.add(item.type, '')
  }
}

export const runCodexCodeAgent: CodeAgentBackend = (config, task, workingDir, images, options) =>
  runCodexSession(config, task, workingDir, images, connectCodex, options)
