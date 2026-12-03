import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { RpcObject } from '../tools/builtin/code-agent/codex-rpc'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'

/**
 * Images from Codex's built-in image_gen tool (`[operator] image_generation`). app-server reports
 * each one as an `imageGeneration` item: the PNG inline as base64 in `result`, and `savedPath`
 * under `$CODEX_HOME/generated_images/<thread>/`, which no channel can reach. egirl copies it
 * into the workspace and names it in the reply as a markdown image, which Discord attaches.
 */

export const GENERATED_IMAGES_DIR = 'images'

/** Told to the model, so it knows where its images end up without copying them itself. */
export const IMAGE_GENERATION_NOTE = `## Generated images

Images you make with image_gen are copied by egirl to \`${GENERATED_IMAGES_DIR}/\` in your workspace, keeping the file name Codex reports, and attached to your reply automatically. Don't copy them yourself; refer to them by that path.`

/** An `imageGeneration` item saved into the workspace; undefined if it failed or had no image. */
export function saveGeneratedImage(item: RpcObject, workspaceDir: string): string | undefined {
  if (item.status === 'failed' || item.failure) {
    log.warn('operator', `Codex image generation failed: ${JSON.stringify(item.failure ?? null)}`)
    return undefined
  }
  const savedPath = typeof item.savedPath === 'string' ? item.savedPath : undefined
  const stem = savedPath ? basename(savedPath) : `${String(item.id)}.png`
  const name = stem.replace(/[^\w.-]/g, '_')
  const dir = join(workspaceDir, GENERATED_IMAGES_DIR)
  const path = join(dir, name.toLowerCase().endsWith('.png') ? name : `${name}.png`)
  try {
    mkdirSync(dir, { recursive: true })
    if (typeof item.result === 'string' && item.result) {
      writeFileSync(path, Buffer.from(item.result, 'base64'))
    } else if (savedPath) {
      copyFileSync(savedPath, path)
    } else {
      log.warn('operator', `Codex image ${String(item.id)} came with no data and no file`)
      return undefined
    }
  } catch (error) {
    log.warn('operator', `Codex image ${String(item.id)} not saved: ${errorMessage(error)}`)
    return undefined
  }
  log.info('operator', `Codex generated an image: ${path}`)
  return path
}

/** The reply with a markdown image for each saved path it does not already name. */
export function withGeneratedImages(content: string, paths: string[]): string {
  const missing = paths.filter(
    (p) =>
      !content.includes(`](${p})`) &&
      !content.includes(`](${GENERATED_IMAGES_DIR}/${basename(p)})`),
  )
  if (missing.length === 0) return content
  const refs = missing.map((p) => `![generated image](${p})`).join('\n')
  return content.trim() ? `${content.trimEnd()}\n\n${refs}` : refs
}

/** Leads the next turn, so the thread itself records where last turn's images went. */
export function generatedImagesNote(paths: string[]): string {
  return `(egirl saved the images you generated last turn to: ${paths.join(', ')})`
}
