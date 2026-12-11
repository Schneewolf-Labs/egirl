import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { HANDLE_RE, resolveImageRefs } from '../../agent/attachments'
import type { ImageBackendConfig } from '../../config'
import { GENERATED_IMAGES_DIR } from '../../operator/codex-images'
import { errorMessage } from '../../util/errors'
import { log } from '../../util/logger'
import { releaseDuring } from '../lock'
import type { Tool, ToolCallContext, ToolResult } from '../types'
import { type ImageApiResult, requestImages } from './image-api'
import { ASPECT_LONG_SIDE, describeInfo, MAX_IMAGES, parseRequest } from './image-params'

/**
 * generate_image and edit_image: the agent's hands for the image servers in [image_gen]. Each
 * image is saved to <workspace>/images/ (where Codex's own images go) and returned in
 * ToolResult.images, which the run names at the end of its reply as a markdown image, so
 * Discord attaches it and the terminal prints the path (operator/codex-images.ts).
 */

export interface ImageGenToolsConfig {
  backends: ImageBackendConfig[]
  defaultBackend: string
  workspaceDir: string
  /** Let edit_image take file paths, not only this session's attachment handles. */
  allowPaths: boolean
}

function extensionOf(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'webp'
  if (bytes.subarray(0, 3).toString('latin1') === 'GIF') return 'gif'
  return 'png'
}

/** Write each image to <workspace>/images/<backend>-<time>-<rand>-<i>.<ext>; absolute paths. */
export function saveImages(workspaceDir: string, backend: string, images: Buffer[]): string[] {
  const dir = join(workspaceDir, GENERATED_IMAGES_DIR)
  mkdirSync(dir, { recursive: true })
  const stem = `${backend.replace(/[^\w.-]/g, '_')}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
  return images.map((bytes, i) => {
    const path = join(dir, `${stem}-${i + 1}.${extensionOf(bytes)}`)
    writeFileSync(path, bytes)
    return path
  })
}

function backendList(backends: ImageBackendConfig[], defaultName: string): string {
  return backends
    .map((b) => {
      const tag = b.name === defaultName ? ' (default)' : ''
      return `- ${b.name}${tag}${b.description ? `: ${b.description}` : ''}`
    })
    .join('\n')
}

const OPTIONAL_PARAMS = {
  size: {
    type: 'string',
    description: `"WxH" like "1024x1024", "auto", a resolution tier ("1K", "2K", "4K", "8K"), an aspect ratio like "16:9", or "<ratio> <tier>" like "16:9 2K" (OpenAI backends map ratios to a ${ASPECT_LONG_SIDE}px long side; Gemini backends send aspectRatio and imageSize natively).`,
  },
  n: { type: 'integer', description: `How many images, 1-${MAX_IMAGES} (default 1)` },
  seed: { type: 'integer', description: 'Seed for a reproducible result; omit for random' },
  steps: { type: 'integer', description: 'Sampling steps; omit for the server default' },
  negative_prompt: { type: 'string', description: 'What to avoid, if the model supports it' },
  guidance: { type: 'number', description: 'Guidance scale; omit for the server default' },
}

interface ToolSpec {
  name: 'generate_image' | 'edit_image'
  kind: 'generations' | 'edits'
  backends: ImageBackendConfig[]
  defaultBackend: string
}

function definition(spec: ToolSpec, allowPaths: boolean) {
  const list = backendList(spec.backends, spec.defaultBackend)
  const lead =
    spec.kind === 'generations'
      ? 'Generate images from a text prompt.'
      : 'Edit or restyle existing images from a text prompt (the images are uploaded with it).'
  const imagesParam = {
    type: 'array',
    items: { type: 'string' },
    description: allowPaths
      ? 'Input images: handles of attached images (img1, img2, ...) or image file paths (workspace-relative or absolute), e.g. one you generated under images/'
      : 'Input images: handles of attached images (img1, img2, ...)',
  }
  return {
    name: spec.name,
    description:
      `${lead} Each image is saved under ${GENERATED_IMAGES_DIR}/ in your workspace and attached to your reply automatically. ` +
      `Slow (often a minute or more per image). Backends:\n${list}`,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to draw, in the style the backend wants' },
        ...(spec.kind === 'edits' && { images: imagesParam }),
        backend: {
          type: 'string',
          description: `Which backend (${spec.backends.map((b) => b.name).join(', ')}); default ${spec.defaultBackend}`,
        },
        ...OPTIONAL_PARAMS,
      },
      required: spec.kind === 'edits' ? ['prompt', 'images'] : ['prompt'],
    },
  }
}

function createImageTool(spec: ToolSpec, config: ImageGenToolsConfig): Tool {
  const names = spec.backends.map((b) => b.name).join(', ')
  return {
    definition: definition(spec, config.allowPaths),
    async execute(params, _cwd, ctx?: ToolCallContext): Promise<ToolResult> {
      const wanted = typeof params.backend === 'string' ? params.backend.trim() : ''
      const name = wanted || spec.defaultBackend
      const backend = spec.backends.find((b) => b.name.toLowerCase() === name.toLowerCase())
      if (!backend) {
        const other = config.backends.find((b) => b.name.toLowerCase() === name.toLowerCase())
        return {
          success: false,
          output: other
            ? `Backend ${other.name} does not take edits. Backends that do: ${names}`
            : `Unknown image backend "${name}". Configured: ${names}`,
        }
      }
      const req = parseRequest(params)
      if (typeof req === 'string') return { success: false, output: req }

      let inputs: string[] = []
      if (spec.kind === 'edits') {
        const refs = Array.isArray(params.images)
          ? params.images.filter((r): r is string => typeof r === 'string')
          : []
        if (refs.length === 0)
          return { success: false, output: 'images is required: at least one input image' }
        const pathRefs = refs.filter((r) => !HANDLE_RE.test(r.trim()))
        if (!config.allowPaths && pathRefs.length > 0) {
          return {
            success: false,
            output: `Image paths are disabled here; pass attached image handles (img1, img2, ...) instead of ${pathRefs.join(', ')}.`,
          }
        }
        const { paths, missing } = resolveImageRefs(refs, config.workspaceDir, ctx?.sessionId)
        if (missing.length > 0) {
          return {
            success: false,
            output: `Could not find image(s): ${missing.join(', ')}. Pass handles like img1 or paths to existing image files.`,
          }
        }
        inputs = paths
      }

      const result: ImageApiResult = await releaseDuring(ctx?.lock, () =>
        requestImages(backend, spec.kind, req, inputs, ctx?.signal),
      )
      if (!result.ok) return { success: false, output: result.error }

      let saved: string[]
      try {
        saved = saveImages(config.workspaceDir, backend.name, result.images)
      } catch (error) {
        return {
          success: false,
          output: `Generated, but could not save to ${GENERATED_IMAGES_DIR}/: ${errorMessage(error)}`,
        }
      }
      log.info('tools', `${spec.name} via ${backend.name}: ${saved.join(', ')}`)
      const rel = saved.map((p) => `${GENERATED_IMAGES_DIR}/${basename(p)}`)
      const verb = spec.kind === 'edits' ? 'Edited' : 'Generated'
      const count = saved.length === 1 ? '1 image' : `${saved.length} images`
      const capped = Number(params.n) > MAX_IMAGES ? ` (n capped at ${MAX_IMAGES})` : ''
      return {
        success: true,
        output:
          `${verb} ${count} with ${backend.name}${describeInfo(result.info)}${capped}:\n${rel.join('\n')}\n` +
          'egirl attaches them to your reply automatically.',
        images: saved,
      }
    },
  }
}

/** generate_image, plus edit_image when any backend takes edits. */
export function createImageGenTools(config: ImageGenToolsConfig): Tool[] {
  const tools = [
    createImageTool(
      {
        name: 'generate_image',
        kind: 'generations',
        backends: config.backends,
        defaultBackend: config.defaultBackend,
      },
      config,
    ),
  ]
  const editable = config.backends.filter((b) => b.edits)
  const first = editable[0]
  if (first) {
    const fallback = editable.some((b) => b.name === config.defaultBackend)
      ? config.defaultBackend
      : first.name
    tools.push(
      createImageTool(
        { name: 'edit_image', kind: 'edits', backends: editable, defaultBackend: fallback },
        config,
      ),
    )
  }
  return tools
}
