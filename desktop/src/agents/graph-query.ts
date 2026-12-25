import { DatabaseSync } from 'node:sqlite'
import { lstatSync, realpathSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AnalysisError } from '../auto-errors'

export const relationSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['symbol'],
  properties: { symbol: { type: 'string', maxLength: 96, pattern: '^[A-Za-z_$][A-Za-z0-9_$]*$' } },
}
const symbol = z
  .string()
  .max(96)
  .regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/)
export function relations(root: string, args: unknown) {
  const parsed = z.strictObject({ symbol }).safeParse(args)
  if (!parsed.success) {
    throw new AnalysisError('arguments')
  }
  const file = join(root, '.codegraph', 'codegraph.db')
  try {
    // 只读打开指定目录已有的常规数据库。拒绝路径重定向，绝不调用索引更新或搜索上级目录。
    if (
      realpathSync.native(file) !== file ||
      !lstatSync(file).isFile() ||
      lstatSync(file).nlink !== 1 ||
      ['-wal', '-shm', '-journal'].some(
        (s) => existsSync(file + s) && !lstatSync(file + s).isFile()
      )
    ) {
      throw Error()
    }
    const db = new DatabaseSync(file, { readOnly: true, allowExtension: false })
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=250')
      const query =
        db.prepare(`SELECT a.name AS caller,b.name AS callee FROM nodes a JOIN edges e ON a.id=e.source
     JOIN nodes b ON b.id=e.target WHERE e.kind='calls' AND a.name=?
     UNION SELECT a.name AS caller,b.name AS callee FROM nodes b JOIN edges e ON b.id=e.target
     JOIN nodes a ON a.id=e.source WHERE e.kind='calls' AND b.name=? LIMIT 32`)
      const rows = query
        .all(parsed.data.symbol, parsed.data.symbol)
        .filter(
          (row) => symbol.safeParse(row.caller).success && symbol.safeParse(row.callee).success
        )
      return JSON.stringify({ calls: rows })
    } finally {
      db.close()
    }
  } catch {
    throw new AnalysisError('index')
  }
}
