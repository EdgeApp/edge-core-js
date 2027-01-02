/**
 * Splits a login file name into its parts.
 * The normal file for a login has no date, so it counts as the oldest one.
 */
export function parseLoginPath(path: string): { date: number; id: string } {
  const [, id = '', date = '0'] =
    path.match(/^logins\/([^-]+)(?:-(\d+))?\.json$/) ?? []
  return { date: Number(date), id }
}

/**
 * Puts the newest login files last, since disklets can list them in any order.
 * If a login has several files, the last one is the one to use.
 */
export function sortLoginPaths(paths: string[]): string[] {
  return [...paths].sort(
    (a, b) => parseLoginPath(a).date - parseLoginPath(b).date
  )
}
