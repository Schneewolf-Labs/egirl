import { log } from './logger'

export interface ResizeBox {
  maxWidth: number
  /** Also bound the height, keeping the aspect ratio. Omitted, only the width is bounded. */
  maxHeight?: number
}

/** A resizer: writes `input` scaled down into `output`, true when one ran and succeeded. */
export type ImageResizer = (input: string, output: string, box: ResizeBox) => Promise<boolean>

export async function commandExists(cmd: string): Promise<boolean> {
  const proc = Bun.spawn(['which', cmd], { stdout: 'ignore', stderr: 'ignore' })
  const code = await proc.exited
  return code === 0
}

/**
 * Scale an image down to fit `box`, never up, with whatever is installed: ImageMagick, then
 * ffmpeg. Best effort by design: false when none is installed or every one failed, and the
 * caller decides whether the original will do. The output format follows `output`'s extension,
 * so this also converts. Only the first frame of an animated image is kept.
 * `input` and `output` may be the same path.
 */
export const resizeImage: ImageResizer = async (input, output, box) => {
  const geometry = box.maxHeight ? `${box.maxWidth}x${box.maxHeight}>` : `${box.maxWidth}>`
  const scale = box.maxHeight
    ? `scale='min(${box.maxWidth},iw)':'min(${box.maxHeight},ih)':force_original_aspect_ratio=decrease`
    : // -2 keeps the aspect ratio and an even height, which some encoders require.
      `scale='min(${box.maxWidth},iw)':-2`
  const isJpeg = /\.jpe?g$/i.test(output)
  const attempts = [
    { cmd: 'magick', args: [`${input}[0]`, '-resize', geometry, output] },
    { cmd: 'convert', args: [`${input}[0]`, '-resize', geometry, output] },
    {
      cmd: 'ffmpeg',
      args: [
        '-y',
        '-i',
        input,
        '-frames:v',
        '1',
        '-vf',
        scale,
        ...(isJpeg ? ['-q:v', '3'] : []),
        output,
      ],
    },
  ]
  for (const a of attempts) {
    if (!(await commandExists(a.cmd))) continue
    const proc = Bun.spawn([a.cmd, ...a.args], { stdout: 'ignore', stderr: 'ignore' })
    if ((await proc.exited) === 0) return true
  }
  log.debug('image', 'No image resizer worked (magick/convert/ffmpeg)')
  return false
}
