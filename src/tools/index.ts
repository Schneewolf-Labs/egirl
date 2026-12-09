export {
  type CodeAgentConfig,
  createBrowserTools,
  createCodeAgentTool,
  createGitHubTools,
  createMemoryTools,
  createPeerTools,
  createProcessTools,
  createSkillReadTool,
  createTaskTools,
  createWebSearchTool,
  createWorkingMemoryTool,
  editTool,
  execTool,
  type GitHubConfig,
  gitCommitTool,
  gitDiffTool,
  gitLogTool,
  gitPrStateTool,
  gitShowTool,
  gitStatusTool,
  globTool,
  type PeerToolsConfig,
  readTool,
  screenshotTool,
  type WebSearchConfig,
  webResearchTool,
  writeTool,
} from './builtin'
export {
  createToolExecutor,
  ToolExecutor,
} from './executor'
export { hasToolCalls, parseToolCalls } from './format'
export {
  createProcessRegistry,
  type ProcessRegistry,
  type ProcessSnapshot,
  type ProcessStatus,
} from './process-registry'
export type { Tool, ToolDefinition, ToolResult } from './types'

import { join } from 'node:path'
import type { BrowserManager } from '../browser'
import type { RuntimeConfig } from '../config'
import type { ConversationStore } from '../conversation'
import type { MemoryManager } from '../memory'
import { withSkillLedger } from '../skills/ledger'
import type { Skill } from '../skills/types'
import { log } from '../util/logger'
import {
  type CodeAgentConfig,
  calculateTool,
  createBrowserTools,
  createCodeAgentTool,
  createConsultTool,
  createGitHubTools,
  createMemoryTools,
  createPeerTools,
  createProcessTools,
  createReadTool,
  createWebResearchTool,
  createWebSearchTool,
  createWorkingMemoryTool,
  editTool,
  execTool,
  type GitHubConfig,
  gitCommitTool,
  gitDiffTool,
  gitLogTool,
  gitPrStateTool,
  gitShowTool,
  gitStatusTool,
  globTool,
  screenshotTool,
  writeTool,
} from './builtin'
import { createImageGenTools } from './builtin/image-gen'
import { createProcessWaitTool } from './builtin/process-wait'
import { createRunCodeTool, readyLanguages, sandboxUnavailable } from './builtin/run-code'
import { createSessionSearchTool } from './builtin/session-search'
import { createSkillReadTool as buildSkillReadTool } from './builtin/skill'
import { createSkillManageTool } from './builtin/skill-manage'
import { createToolExecutor } from './executor'
import type { ProcessRegistry } from './process-registry'
import type { Tool, ToolResult } from './types'

const MEMORY_NOT_INITIALIZED =
  'Memory system failed to start on this instance (see its startup log); use working_memory or MEMORY.md instead.'

function memoryStub(name: string, description: string, requiredParam: string): Tool {
  return {
    definition: {
      name,
      description,
      parameters: {
        type: 'object',
        properties: { [requiredParam]: { type: 'string', description: `The ${requiredParam}` } },
        required: [requiredParam],
      },
    },
    async execute(): Promise<ToolResult> {
      return { success: false, output: MEMORY_NOT_INITIALIZED }
    },
  }
}

/**
 * Create tool executor with tools gated by config toggles.
 * Each tool category can be enabled/disabled via [tools] in egirl.toml.
 * System-level gates (MemoryManager, GitHubConfig, etc.) still apply on top.
 */
export function createDefaultToolExecutor(
  config: RuntimeConfig,
  memory?: MemoryManager,
  codeAgent?: CodeAgentConfig,
  github?: GitHubConfig,
  browser?: BrowserManager,
  processRegistry?: ProcessRegistry,
  skills?: Skill[],
  conversationStore?: ConversationStore,
  visionSupported?: boolean,
  canSeeImages?: boolean,
) {
  const executor = createToolExecutor()
  const t = config.tools

  /**
   * Five tool groups need a [tools] flag AND a dependency, and when the dependency is absent
   * they used to just... not exist. No message, no stub, nothing to notice. `web_search`
   * defaults to TRUE while needing a [searxng] url, so the DEFAULT install silently has no
   * web search at all -- which is how this audit started.
   *
   * The memory branch below already gets this right by registering explanatory stubs. This is
   * the cheap version of the same idea for the rest: say it once, at startup, naming both the
   * flag and what is missing, and how to silence it.
   */
  const missingDep = (flag: string, needs: string) => {
    log.warn(
      'tools',
      `[tools] ${flag} = true but ${needs} — those tools are NOT registered. ` +
        `Configure it, or set ${flag} = false to silence this.`,
    )
  }

  // File tools (read, write, edit, glob). Writes into a skills directory are recorded in the
  // skill mutation ledger (content-addressed before/after), making every skill edit — /learn,
  // manual, or a future autonomous pass — individually rollbackable. Telemetry, not a gate.
  if (t.files) {
    // An image file read by a model that cannot see comes back described, not as pixels.
    const readTool = createReadTool({ canSeeImages })
    // Optional chain: tests construct minimal configs without a skills section.
    const skillsDirs = config.skills?.dirs ?? []
    if (skillsDirs.length > 0) {
      const ledgerDir = join(config.workspace.path, '.skill-ledger')
      executor.registerAll([
        readTool,
        withSkillLedger(writeTool, skillsDirs, ledgerDir),
        withSkillLedger(editTool, skillsDirs, ledgerDir),
        globTool,
      ])
    } else {
      executor.registerAll([readTool, writeTool, editTool, globTool])
    }
  }

  // Arithmetic. Harmless (no I/O), so it stays on even where exec is off.
  if (t.calculate) {
    executor.register(calculateTool)
  }

  // Sandboxed interpreter. No network and no host files, so like calculate it suits an
  // instance where exec is off; it needs bwrap, which is checked here rather than on first use.
  if (t.runCode) {
    const unavailable = sandboxUnavailable()
    const ready = unavailable ? [] : readyLanguages(config.runCode)
    if (unavailable) missingDep('run_code', unavailable)
    else if (ready.length === 0)
      missingDep('run_code', 'none of [run_code] languages has an interpreter')
    else executor.register(createRunCodeTool(config.runCode, ready))
  }

  // Shell execution
  if (t.exec) {
    executor.register(execTool)
  }

  // Search over the agent's own past conversations. Needs only persistence: it reads what is
  // already stored, needs no embeddings, and an agent that can remember should be able to
  // look things up. It searches every session, so [tools] session_search turns it off for an
  // instance whose sessions belong to different people.
  if (t.sessionSearch && conversationStore) {
    executor.register(createSessionSearchTool(conversationStore))
  }

  // Background process registry (start/list/output/send_input/stop)
  if (t.process && processRegistry) {
    const pt = createProcessTools(processRegistry)
    executor.registerAll([
      pt.processStartTool,
      pt.processListTool,
      pt.processOutputTool,
      pt.processSendInputTool,
      pt.processStopTool,
      createProcessWaitTool({ registry: processRegistry }),
    ])
  } else if (t.process) missingDep('process', 'no process registry was created')

  // Git tools
  if (t.git) {
    executor.registerAll([
      gitStatusTool,
      gitDiffTool,
      gitLogTool,
      gitCommitTool,
      gitShowTool,
      gitPrStateTool,
    ])
  }

  // Screenshot. Explicit true/false in the toml always wins; unset means auto — register
  // only when the endpoint actually accepts images (probed via /props modalities.vision).
  // Offering the tool to a text-only endpoint invites a screenshot into the session that
  // then 500s every request wholesale.
  if (t.screenshot === true || (t.screenshot === 'auto' && visionSupported === true)) {
    executor.register(screenshotTool)
  }

  // Web research
  if (t.webResearch) {
    executor.register(createWebResearchTool(t.webResearchPrivate))
  }

  // Consultant models (read-only second opinions from bigger-context endpoints).
  // Like peers: no warning when unconfigured — having no consultants is the normal state.
  if (t.consult && config.consultants && config.consultants.length > 0) {
    executor.register(createConsultTool(config.consultants, config.workspace.path, t.consultFiles))
  }

  // Image generation over the OpenAI Images API. Configuring [[image_gen.backends]] is the
  // switch, as [[consultants]] is for consult: no backends, no tools, no warning. edit_image
  // takes file paths only where the file tools are on; elsewhere just attachment handles.
  if (config.imageGen && config.workspace?.path) {
    executor.registerAll(
      createImageGenTools({
        ...config.imageGen,
        workspaceDir: config.workspace.path,
        allowPaths: t.files,
      }),
    )
  }

  // Peer agents (agent-to-agent messaging over the egirl-peer HTTP protocol).
  // No warning when unconfigured — unlike web_search, having no peers is the normal state.
  // Discovery runs after the executor is built and replaces config.peers, so the tools read
  // it live, and are registered whenever discovery could supply a peer later.
  const hasStaticPeers = (config.peers?.length ?? 0) > 0
  if (t.peers && (hasStaticPeers || config.peerDiscovery?.enabled)) {
    const pt = createPeerTools({
      selfName: config.source.instance ?? 'egirl',
      peers: () => config.peers ?? [],
    })
    executor.registerAll([pt.peerMessageTool, pt.peerListTool])
  }

  // Web search (available if searxng is configured)
  if (t.webSearch && config.searxng) {
    executor.register(
      createWebSearchTool({
        url: config.searxng.url,
        apiKey: config.searxng.apiKey,
      }),
    )
  } else if (t.webSearch) missingDep('web_search', 'no [searxng] url is configured')

  // [memory] enabled = false takes every memory tool with it, working_memory included, and
  // registers no stubs either: memory is off by choice, not broken. Config loading already
  // folds it into tools.memory; checked again here for configs built by hand.
  const hasMemoryTools = t.memory && config.memory?.enabled !== false

  // Working memory (MEMORY.md curation under a char budget). Needs only the workspace —
  // it works even when the embedding-backed memory system is not configured. (Optional
  // chain: tests construct minimal configs without a workspace section.)
  if (hasMemoryTools && config.workspace?.path) {
    executor.register(createWorkingMemoryTool(config.workspace.path))
  }

  // Memory tools (functional if MemoryManager provided)
  if (hasMemoryTools) {
    if (memory) {
      const tools = createMemoryTools(memory)
      executor.registerAll([
        tools.memorySearchTool,
        tools.memoryGetTool,
        tools.memorySetTool,
        tools.memoryDeleteTool,
        tools.memoryListTool,
        tools.memoryRecallTool,
      ])
    } else {
      // Register stubs that return helpful error messages
      executor.registerAll([
        memoryStub(
          'memory_search',
          'Search through stored memories using semantic search',
          'query',
        ),
        memoryStub('memory_get', 'Retrieve a specific memory by key', 'key'),
      ])
    }
  }

  // Skills are listed in the prompt by name and description only; this fetches a body on demand.
  // Registered only when skills are loaded, so the model is never offered a tool with nothing
  // behind it.
  if (skills && skills.length > 0) {
    executor.register(buildSkillReadTool(skills))
  }

  // Structured skill mutations (create/patch/archive with lint + ledger + provenance guards).
  // Registered whenever a skills directory exists — authoring the FIRST skill needs it too.
  if (t.skillManage && (config.skills?.dirs?.length ?? 0) > 0 && config.workspace?.path) {
    executor.register(
      createSkillManageTool(config.skills.dirs, join(config.workspace.path, '.skill-ledger')),
    )
  }

  // Code agent tool (available if claude code config provided)
  if (t.codeAgent && codeAgent) {
    executor.register(createCodeAgentTool(codeAgent))
  } else if (t.codeAgent)
    missingDep('code_agent', 'no [channels.code_agent] or [channels.claude_code] config was found')

  // GitHub tools (available if GITHUB_TOKEN is set)
  if (t.github && github) {
    const gh = createGitHubTools(github)
    executor.registerAll([
      gh.ghPrListTool,
      gh.ghPrViewTool,
      gh.ghPrCreateTool,
      gh.ghPrReviewTool,
      gh.ghPrCommentTool,
      gh.ghIssueListTool,
      gh.ghIssueViewTool,
      gh.ghIssueCommentTool,
      gh.ghIssueUpdateTool,
      gh.ghCiStatusTool,
      gh.ghBranchCreateTool,
      gh.ghReleaseListTool,
    ])
  } else if (t.github)
    missingDep('github', 'no [github] config was found (needs GITHUB_TOKEN and a [github] section)')

  // Browser tools (available if BrowserManager provided)
  if (t.browser && browser) {
    const bt = createBrowserTools(browser)
    executor.registerAll([
      bt.browserNavigateTool,
      bt.browserClickTool,
      bt.browserFillTool,
      bt.browserSnapshotTool,
      bt.browserScreenshotTool,
      bt.browserSelectTool,
      bt.browserCheckTool,
      bt.browserHoverTool,
      bt.browserWaitTool,
      bt.browserEvalTool,
      bt.browserCloseTool,
    ])
  } else if (t.browser) missingDep('browser', 'no browser manager was created')

  return executor
}
