import { realpathSync } from 'fs'

/**
 * One code agent at a time per working directory.
 *
 * The session mutex used to serialize every code_agent run in the process, because the run
 * happened inside a tool phase that held it. Runs now let that lock go while their agent works
 * (src/tools/lock.ts), so two sessions could otherwise start two agents editing the same tree,
 * each one's git evidence claiming the other's commits. Agents in different directories run
 * side by side.
 */
export interface WorkingDirLocks {
  /** Resolves once `dir` is free, with the function that frees it again. */
  lock(dir: string): Promise<() => void>
}

export function createWorkingDirLocks(): WorkingDirLocks {
  const tails = new Map<string, Promise<void>>()
  return {
    async lock(dir: string): Promise<() => void> {
      const key = realpathSync(dir)
      const previous = tails.get(key) ?? Promise.resolve()
      let free = (): void => {}
      const mine = new Promise<void>((resolve) => {
        free = resolve
      })
      const tail = previous.then(() => mine)
      tails.set(key, tail)
      await previous
      return () => {
        free()
        if (tails.get(key) === tail) tails.delete(key)
      }
    },
  }
}
