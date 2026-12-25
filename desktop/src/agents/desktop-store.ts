import { chmodSync, lstatSync, realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { Cipher } from '../tasks/store'
import { z } from 'zod'
import { digest } from './journal'

export function directoryKey(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory() || realpathSync(path) !== path) {
    throw Error('工作区已变化，请重新选择')
  }
  return digest([path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)])
}
const record = z.strictObject({ agentRef: z.uuid(), root: z.string(), key: z.string() })
export function desktopStore(file: string, vault: () => Cipher) {
  const db = new DatabaseSync(file)
  if (file !== ':memory:') {
    chmodSync(file, 0o600)
  }
  db.exec(`
   PRAGMA journal_mode=WAL;
   PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS agent_workspace_v1(agentRef TEXT PRIMARY KEY,body BLOB NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS agent_switch_v1(name TEXT PRIMARY KEY, enabled INTEGER NOT NULL) STRICT;
 `)
  function workspace(agentRef: string) {
    const row = db.prepare('SELECT body FROM agent_workspace_v1 WHERE agentRef=?').get(agentRef)
    if (row) {
      const value = record.parse(JSON.parse(vault().open(Buffer.from(row.body as Uint8Array))))
      if (value.agentRef !== agentRef || value.key !== directoryKey(value.root)) {
        throw Error('工作区身份已变化，请重新选择')
      }
      return value.root
    }
  }
  function select(agentRef: string, root?: string) {
    if (!root) {
      db.prepare('DELETE FROM agent_workspace_v1 WHERE agentRef=?').run(agentRef)
      return
    }
    const sealed = vault().seal(JSON.stringify({ agentRef, root, key: directoryKey(root) }))
    db.prepare('INSERT OR REPLACE INTO agent_workspace_v1 VALUES(?,?)').run(agentRef, sealed)
  }
  function outbound() {
    return (
      db.prepare("SELECT enabled FROM agent_switch_v1 WHERE name='outbound'").get()?.enabled === 1
    )
  }
  function setOutbound(enabled: boolean) {
    db.prepare("INSERT OR REPLACE INTO agent_switch_v1 VALUES('outbound',?)").run(Number(enabled))
  }
  return { db, workspace, select, outbound, setOutbound }
}
