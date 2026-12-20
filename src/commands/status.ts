import type { RuntimeConfig } from '../config'
import { CLAUDE_CODE_FALLBACK_WARNING } from '../config/deprecations'
import { checkEmbeddings } from '../instances/preflight'
import { createProviderRegistry } from '../providers'
import { loadSkillsFromDirectories } from '../skills'
import { BOLD, colors, DIM, getTheme, RESET } from '../ui/theme'
import { errorMessage } from '../util/errors'

export async function showStatus(config: RuntimeConfig): Promise<void> {
  const c = colors()
  const theme = getTheme()

  console.log(`\n${c.secondary}${BOLD}egirl${RESET} ${DIM}Status${RESET}\n`)

  console.log(`${c.primary}Configuration${RESET}`)
  console.log(`  ${DIM}Config${RESET}      ${config.source.path ?? 'built-in defaults'}`)
  if (config.source.instance || config.source.profile || config.source.persona) {
    console.log(
      `  ${DIM}Instance${RESET}    ${config.source.instance ?? 'default'} ${DIM}(profile=${config.source.profile ?? 'top-level'}, persona=${config.source.persona ?? 'top-level'})${RESET}`,
    )
  }
  console.log(`  ${DIM}Workspace${RESET}   ${config.workspace.path}`)
  console.log(
    `  ${DIM}Theme${RESET}       ${c.accent}${theme.name}${RESET} ${DIM}(${theme.label})${RESET}`,
  )
  if (config.operator && config.operator.provider !== 'local') {
    const model = config.operator.model ? ` ${DIM}(${config.operator.model})${RESET}` : ''
    console.log(`  ${DIM}Operator${RESET}    ${config.operator.provider}${model}`)
  }
  if (config.local.isNone) {
    console.log(`  ${DIM}Local Model${RESET} none ${DIM}(side work disabled)${RESET}`)
  } else if (config.local.isClaude) {
    console.log(`  ${DIM}Local Model${RESET} claude ${DIM}(${config.local.model})${RESET}`)
  } else if (config.local.isCodex) {
    console.log(`  ${DIM}Local Model${RESET} codex ${DIM}(${config.local.model})${RESET}`)
  } else if (config.local.isAntigravity) {
    const model = config.local.model ? ` ${DIM}(${config.local.model})${RESET}` : ''
    console.log(`  ${DIM}Local Model${RESET} antigravity${model}`)
  } else {
    console.log(`  ${DIM}Local Model${RESET} ${config.local.model}`)
    console.log(`  ${DIM}Endpoint${RESET}    ${config.local.endpoint}`)
  }

  if (config.local.embeddings) {
    console.log(
      `  ${DIM}Embeddings${RESET}  ${config.local.embeddings.model} ${DIM}@ ${config.local.embeddings.endpoint}${RESET}`,
    )
    console.log(
      `              ${DIM}${config.local.embeddings.dimensions}d, multimodal=${config.local.embeddings.multimodal}${RESET}`,
    )
  }

  if (config.channels.codeAgent) {
    console.log(
      `  ${DIM}Code Agent${RESET} ${config.channels.codeAgent.provider ?? 'claude'} ${DIM}(${config.channels.codeAgent.permissionMode})${RESET}`,
    )
    if (config.source.codeAgentUsesClaudeCodeFallback) {
      console.log(`              ${c.warning}${CLAUDE_CODE_FALLBACK_WARNING}${RESET}`)
    }
  } else {
    console.log(`  ${DIM}Code Agent${RESET} ${c.muted}not configured${RESET}`)
  }
  console.log(
    `  ${DIM}Permissions${RESET} ${config.permissionSupervisor.mode} ${DIM}(default=${config.permissionSupervisor.defaultAction})${RESET}`,
  )

  // Show loaded skills
  let skills: Awaited<ReturnType<typeof loadSkillsFromDirectories>> = []
  try {
    skills = await loadSkillsFromDirectories(config.skills.dirs)
  } catch {
    /* already logged */
  }
  console.log(`\n${c.primary}Skills${RESET} ${DIM}(${skills.length} loaded)${RESET}`)
  for (const skill of skills) {
    const emoji = skill.metadata.openclaw?.emoji ?? ''
    const complexity = skill.metadata.egirl?.complexity ?? 'auto'
    const status = skill.enabled ? `${c.success}enabled${RESET}` : `${c.muted}disabled${RESET}`
    console.log(
      `  ${emoji ? `${emoji} ` : ''}${skill.name} ${DIM}[${complexity}]${RESET} ${status}`,
    )
  }

  // Test local provider connection
  console.log(`\n${c.primary}Provider Status${RESET}`)
  if (config.local.isNone) {
    console.log(`  ${DIM}Local${RESET}       ${c.muted}none (side work disabled)${RESET}`)
  } else {
    try {
      const providers = createProviderRegistry(config)
      const testResponse = await providers.local.chat({
        messages: [{ role: 'user', content: 'Say "ok" and nothing else.' }],
      })
      console.log(
        `  ${DIM}Local${RESET}       ${c.success}Connected${RESET} ${DIM}(${testResponse.model})${RESET}`,
      )
    } catch (error) {
      const message = errorMessage(error)
      console.log(`  ${DIM}Local${RESET}       ${c.error}Error${RESET} ${DIM}${message}${RESET}`)
    }
  }

  // Test embeddings service, probed where its provider actually sends requests.
  const embeddings = await checkEmbeddings(config)
  if (embeddings) {
    const state =
      embeddings.level === 'ok'
        ? `${c.success}Connected${RESET}`
        : embeddings.level === 'warn'
          ? `${c.warning}Not probed${RESET}`
          : `${c.error}Error${RESET}`
    console.log(`  ${DIM}Embeddings${RESET}  ${state} ${DIM}${embeddings.message}${RESET}`)
  }

  console.log()
}
