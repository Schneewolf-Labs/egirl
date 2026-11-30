import { isAbsolute, relative, resolve, sep } from 'node:path'

/**
 * Path predicates for the read-only tier: a read is only deterministic when it stays inside the
 * working directory and does not look like a secret. Both err toward "unsafe"; a miss only costs
 * a judge call.
 */

const SECRET_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.env',
])
const SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx']
const SSH_KEY = /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/

/**
 * Whether a path (relative, absolute, a glob or a git `rev:path`) names something that looks like
 * a secret.
 */
export function isSecretPath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').replace(/\/+/g, '/').toLowerCase()
  if (normalized.startsWith('/proc/') || normalized === '/proc') return true
  if (normalized.startsWith('/etc/shadow')) return true
  // `:` too, so a git `HEAD:.env` blob or a `C:` drive splits into its parts.
  const segments = normalized.split(/[/:]/)
  return segments.some(
    (segment, i) =>
      SECRET_SEGMENTS.has(segment) ||
      /^\.env[.*?[]/.test(segment) ||
      SSH_KEY.test(segment) ||
      SECRET_EXTENSIONS.some((ext) => segment.endsWith(ext)) ||
      segment.includes('credentials') ||
      segment.includes('secret') ||
      (segment === 'gh' && segments[i - 1] === '.config'),
  )
}

/**
 * Whether a path stays inside the working directory: relative without a `..` segment, or absolute
 * and under it (`/repo-evil` is not under `/repo`). Works for POSIX and Windows paths.
 */
export function isInsideWorkingDir(path: string, workingDir: string): boolean {
  if (path.split(/[\\/]/).includes('..')) return false
  // `~` expands to home; `C:foo` is relative to drive C's own cwd, not the working directory.
  if (path.startsWith('~') || /^[a-z]:(?![\\/])/i.test(path)) return false
  if (!isAbsolute(path)) return true
  const rel = relative(resolve(workingDir), resolve(path))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
