import { join } from 'path'
import type { RuntimeConfig } from '../config'
import { createEmbeddingProvider, type EmbeddingProvider } from '../memory/embeddings/index'
import { countStale, readVectorStats, reembedMemories } from '../memory/reembed'
import { colors, DIM, RESET } from '../ui/theme'

/**
 * `egirl memory reembed [--all]`: give every memory a vector of the configured size.
 *
 * Without --all: memories whose vector is another size (an earlier model or `dimensions`) and
 * memories with none (saved while the service was down). With --all: every memory, for a model
 * change that kept the size. Batched and resumable; see src/memory/reembed.ts.
 */
export async function runMemory(
  config: RuntimeConfig,
  args: string[],
  embeddingsOverride?: EmbeddingProvider,
): Promise<void> {
  const c = colors()
  const [sub, ...rest] = args
  if (sub !== 'reembed') {
    console.error(`${c.error}error${RESET} usage: egirl memory reembed [--all]`)
    process.exitCode = 1
    return
  }
  const isAll = rest.includes('--all')

  if (config.memory?.enabled === false) {
    console.error(
      `${c.error}error${RESET} memory is off ([memory] enabled = false); nothing to re-embed`,
    )
    process.exitCode = 1
    return
  }

  const emb = config.local.embeddings
  if (!emb) {
    console.error(
      `${c.error}error${RESET} no [local.embeddings] configured; nothing to re-embed with (docs/optional-services.md#embeddings)`,
    )
    process.exitCode = 1
    return
  }

  const dbPath = join(config.workspace.path, 'memory.db')
  const stats = readVectorStats(dbPath)
  if (!stats) {
    console.log(`${c.muted}no memory.db at ${dbPath}; nothing to do${RESET}`)
    return
  }

  const sizes = [...stats.bySize].map(([size, n]) => `${n} at ${size} dims`)
  if (stats.missing > 0) sizes.push(`${stats.missing} with no embedding`)
  console.log(`${DIM}stored:${RESET} ${sizes.join(', ') || 'no memories'}`)
  console.log(
    `${DIM}target:${RESET} ${emb.dimensions} dims, ${emb.provider}/${emb.model} @ ${emb.endpoint}`,
  )

  if (!isAll && countStale(stats, emb.dimensions) === 0) {
    console.log(`${c.success}ok${RESET} every memory already has a ${emb.dimensions}-dim vector`)
    return
  }

  const embeddings =
    embeddingsOverride ??
    createEmbeddingProvider(emb.provider, {
      endpoint: emb.endpoint,
      model: emb.model,
      dimensions: emb.dimensions,
      multimodal: emb.multimodal,
      apiKey: emb.apiKey,
      baseUrl: emb.baseUrl,
    })

  const result = await reembedMemories({
    dbPath,
    embeddings,
    dimensions: emb.dimensions,
    all: isAll,
    onProgress: ({ done, total }) => console.log(`  ${c.accent}→${RESET} ${done}/${total}`),
  })

  if (!result.ok) {
    console.error(
      `${c.error}error${RESET} stopped after ${result.reembedded}: ${result.error}. ` +
        'Finished batches are saved; rerun to continue.',
    )
    process.exitCode = 1
    return
  }

  const resumed =
    result.resumedFrom !== undefined ? ` (resumed after memory #${result.resumedFrom})` : ''
  console.log(`${c.success}done${RESET} ${result.reembedded} re-embedded${resumed}`)
  console.log(`${DIM}running egirl processes keep their cached vectors until restarted${RESET}`)
}
