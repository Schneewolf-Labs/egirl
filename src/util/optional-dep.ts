/** Check whether an optional peerDependency is resolvable without executing it. */
export function isOptionalDepInstalled(pkg: string): boolean {
  try {
    import.meta.resolve(pkg)
    return true
  } catch {
    return false
  }
}

/**
 * Dynamically load an optional runtime dependency (listed as an optional peerDependency in
 * package.json) and surface an actionable install hint if it is not installed.
 */
export async function loadOptionalDep<T>(pkg: string, feature: string): Promise<T> {
  try {
    return (await import(pkg)) as T
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    const msg = err instanceof Error ? err.message : String(err)
    const isMissing =
      code === 'ERR_MODULE_NOT_FOUND' ||
      code === 'MODULE_NOT_FOUND' ||
      msg.includes('Cannot find package') ||
      msg.includes('Cannot find module')
    if (isMissing) {
      throw new Error(
        `Optional dependency "${pkg}" is required for ${feature}, but it is not installed. ` +
          `Install it with: bun add -g ${pkg} (or bun add ${pkg} in a local checkout)`,
      )
    }
    throw err
  }
}
