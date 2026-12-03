import { readFile } from 'fs/promises'
import { errorMessage } from '../../util/errors'
import { imageInfo } from '../../util/image-info'
import { type ImageResizer, resizeImage } from '../../util/image-resize'
import { resolveUserPath } from '../../util/paths'
import type { Tool, ToolResult } from '../types'
import { readImage } from './read-image'

export interface ReadToolOptions {
  /** False when the instance's model cannot view images: an image file comes back described. */
  canSeeImages?: boolean
  /** Scales an image down; the shared ImageMagick/ffmpeg resizer unless a test swaps it. */
  resize?: ImageResizer
}

/**
 * read_file. An image file (PNG, JPEG, GIF, WebP by its magic bytes, whatever its name) comes
 * back as an image the model sees, scaled down by read-image.ts; anything else is text as before.
 */
export function createReadTool(opts: ReadToolOptions = {}): Tool {
  return {
    definition: {
      name: 'read_file',
      description:
        'Reads text files, optionally a range of lines; image files (png/jpeg/gif/webp) come back as images you can see. Line ranges apply to text only.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'The path to the file to read (relative to cwd or absolute)',
          },
          start_line: {
            type: 'number',
            description: 'The starting line number (1-indexed, inclusive)',
          },
          end_line: {
            type: 'number',
            description: 'The ending line number (1-indexed, inclusive)',
          },
        },
        required: ['path'],
      },
    },

    async execute(params: Record<string, unknown>, cwd: string): Promise<ToolResult> {
      const path = params.path as string
      const startLine = params.start_line as number | undefined
      const endLine = params.end_line as number | undefined

      try {
        const fullPath = resolveUserPath(path, cwd)
        const buffer = await readFile(fullPath)

        const info = imageInfo(buffer)
        if (info) {
          if (startLine !== undefined || endLine !== undefined) {
            return {
              success: false,
              output: `${path} is an image (${info.format}); start_line/end_line apply to text files. Read it without them.`,
            }
          }
          return readImage(path, fullPath, buffer, info, {
            canSeeImages: opts.canSeeImages,
            resize: opts.resize ?? resizeImage,
          })
        }

        const content = buffer.toString('utf-8')

        if (startLine !== undefined || endLine !== undefined) {
          const lines = content.split('\n')
          const start = (startLine ?? 1) - 1
          const end = endLine ?? lines.length
          const selectedLines = lines.slice(start, end)

          return {
            success: true,
            output: selectedLines.map((line, i) => `${start + i + 1}: ${line}`).join('\n'),
          }
        }

        return {
          success: true,
          output: content,
        }
      } catch (error) {
        const message = errorMessage(error)
        return {
          success: false,
          output: `Failed to read file: ${message}`,
        }
      }
    },
  }
}

export const readTool: Tool = createReadTool()
