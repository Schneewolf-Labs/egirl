import { isAbsolute, relative, resolve, sep } from 'node:path'
import { log } from '../util/logger'
import type { EgirlConfig, RuntimeConfig } from './schema'

export const DEFAULT_INBOUND_IMAGES_KEEP = 50

/**
 * `[inbound_images]`: where attached images are saved, as a workspace-relative directory. A
 * save_dir that leaves the workspace (`../x`, an absolute path elsewhere) or is the workspace
 * itself is refused with a warning, and saving stays off: the setting is a convenience, not
 * worth refusing to start over.
 */
export function resolveInboundImagesConfig(
  section: EgirlConfig['inbound_images'],
  workspacePath: string,
): RuntimeConfig['inboundImages'] {
  const raw = section?.save_dir?.trim()
  if (!raw) return undefined
  const root = resolve(workspacePath)
  const rel = relative(root, resolve(root, raw))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    log.warn(
      'config',
      `[inbound_images] save_dir = "${raw}" is not a directory inside the workspace (${root}); inbound images will not be saved`,
    )
    return undefined
  }
  let keep = section?.keep ?? DEFAULT_INBOUND_IMAGES_KEEP
  if (!Number.isInteger(keep) || keep < 1) {
    log.warn(
      'config',
      `[inbound_images] keep = ${keep} is not a whole number of at least 1; using ${DEFAULT_INBOUND_IMAGES_KEEP}`,
    )
    keep = DEFAULT_INBOUND_IMAGES_KEEP
  }
  return { saveDir: rel.split(sep).join('/'), keep }
}
