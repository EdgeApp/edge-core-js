import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  writeSync
} from 'fs'

/**
 * Damages a database file the way the native test call does: over the first
 * 4096 bytes, or over everything after them. See `DatabaseDamage.java`.
 */
const marker = Buffer.from(
  'EDGE-CORE-TEST-DAMAGED-DATABASE-THIS-FILE-WAS-DAMAGED-BY-A-TEST!'
)

export function damageFile(file: string, mode: 'header' | 'pages'): void {
  if (hasJournal(file)) throw new Error(`${file} is still open`)

  const { size } = statSync(file)
  const start = mode === 'header' ? 0 : 4096
  const end = mode === 'header' ? Math.min(4096, size) : size
  if (end <= start) throw new Error(`${file} is too short to damage`)

  // In place, since an open connection holds on to the file itself:
  const fd = openSync(file, 'r+')
  try {
    writeSync(fd, Buffer.alloc(end - start, marker), 0, end - start, start)
  } finally {
    closeSync(fd)
  }
}

export function isDamaged(file: string): boolean {
  return readFileSync(file).includes(marker)
}

/** True while a connection has writes that are not in the file yet. */
export function hasJournal(file: string): boolean {
  return existsSync(`${file}-wal`) && statSync(`${file}-wal`).size > 0
}
