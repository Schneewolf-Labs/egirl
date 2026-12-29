import type { PermissionRequest } from '../../../permissions/supervisor'
import { VERSION } from '../../../version'
import type { ToolResult } from '../../types'
import { formatPausedResult } from './approval'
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
  progress?: { actions: ActionLog; lastMessage?: string; cancellation?: string },
): ToolResult {
  if (turn.status !== 'completed') {
    const error = String(object(turn.error).message ?? '').trim()
    const detail =
      turn.status === 'interrupted'
        ? [error, progress?.cancellation].filter(Boolean).join(' ') ||
          'cause unknown (no error from Codex).'
        : error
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
    return { success: false, output: 'Not started: the run was stopped.' }
  const started = Date.now()
  const limits = deadlineLimits(config)
  const approvals = new AbortController()
  const actions = new ActionLog((action) => runOptions.onProgress?.(actionText(action)))
  let lastText = ''
  let connection: CodexConnection | undefined
  let threadId: string | undefined
  let turnId: string | undefined
  let output = ''
  let cancellation: string | undefined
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
    finish({
      success: false,
      output: `Code agent error: ${error.message}\n${output}`,
    })
  // Settle synchronously. A late approval or completion must not win while git builds the report.
  const stopped: ToolResult = { success: false, output: '' }
  const deadline = startDeadline(limits, () => finish(stopped), runOptions.signal)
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
            codexTurnResult(turn, output, workingDir, {
              actions,
              lastMessage: lastText,
              cancellation,
            }),
          )
        }
      },
      async request(id, method, params) {
        if (settled) return
        const approval =
          method === 'item/commandExecution/requestApproval' ||
          method === 'item/fileChange/requestApproval'
        if (!approval || !matches(params)) {
          connection?.reject(id, `Unsupported Codex request: ${method}`)
          fail(new Error(`Codex needs user input: ${method}\n${JSON.stringify(params)}`))
          return
        }
        const offered = Array.isArray(params.availableDecisions)
          ? params.availableDecisions
          : ['accept', 'decline']
        const denial = offered.includes('decline') ? 'decline' : 'cancel'
        if (!config.permissionSupervisor || config.permissionMode === 'plan') {
          connection?.respond(id, { decision: denial })
          const resume = threadId
            ? `\nTo continue without it: code_agent({resume_session: "codex:${threadId}", task: "<what to do instead>"}).`
            : ''
          fail(new Error(`Codex needs approval: ${JSON.stringify(params)}${resume}`))
          return
        }
        const request: PermissionRequest = {
          backend: 'codex',
          kind: 'permission',
          originalTask: task,
          workingDir,
          promptText: JSON.stringify(params),
          toolName: method,
          toolInput: params,
          options: [
            { id: 'accept', label: 'Allow this action once' },
            { id: denial, label: 'Deny this action' },
          ],
          recentContext: output.slice(-3000),
        }
        const decision = await config.permissionSupervisor.decide(request, {
          signal: approvals.signal,
          onHumanWait(isWaiting) {
            if (settled) return
            if (isWaiting) deadline.pause()
            else deadline.resume()
          },
        })
        if (settled) return
        const approved =
          decision.action === 'allow' ||
          (decision.action === 'choose' && decision.optionId === 'accept')
        const allow = approved && offered.includes('accept')
        // Only cancel ends the turn. A normal decline may be followed by other successful work.
        // Don't echo the approval payload or free-form supervisor text into the diagnostic.
        if (!allow && denial === 'cancel' && decision.action !== 'ask_user') {
          const action =
            method === 'item/commandExecution/requestApproval'
              ? 'command execution'
              : 'a file change'
          const reason = approved
            ? `Codex did not offer one-time approval for ${action}.`
            : decision.evaluationFailed
              ? `The permission supervisor could not evaluate ${action} and denied it by default.`
              : `The permission supervisor denied ${action}.`
          cancellation = `${reason} egirl sent "cancel" because Codex offered no "decline" option.`
        }
        connection?.respond(id, { decision: allow ? 'accept' : denial })
        if (decision.action === 'ask_user') {
          finish({
            success: false,
            output: formatPausedResult({
              escalation: { request, decision },
              provider: 'codex',
              sessionId: threadId,
              supervisor: config.permissionSupervisor,
              partial: output || lastText,
            }),
          })
        }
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
      if (typeof object(thread.thread).id !== 'string')
        throw new Error('Codex returned no thread ID')
      threadId = object(thread.thread).id as string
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
        lastMessage: output || lastText,
        sessionId: threadId,
      })
    }
    const thread = threadId ? ` | thread: ${threadId}` : ''
    value.output += `\n\n[code_agent: codex app-server | ${((Date.now() - started) / 1000).toFixed(1)}s${thread}]`
  }

  function recordAction(item: RpcObject): void {
    if (item.type === 'commandExecution') actions.add('command', item.command)
    else if (item.type === 'fileChange' && Array.isArray(item.changes))
      actions.add(
        'edit',
        item.changes.map((change) => String(object(change).path ?? '')).join(', '),
      )
    else if (item.type === 'mcpToolCall') actions.add(`${item.server}.${item.tool}`, item.arguments)
    else if (item.type === 'dynamicToolCall') actions.add(String(item.tool), item.arguments)
    else if (item.type === 'webSearch') actions.add('webSearch', item.query)
  }
}

export const runCodexCodeAgent: CodeAgentBackend = (config, task, workingDir, images, options) =>
  runCodexSession(config, task, workingDir, images, connectCodex, options)
