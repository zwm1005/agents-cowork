import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Cipher } from '../tasks/store'
import { DiscoveryError } from './discovery'

const binding = z.strictObject({
  ref: z.string(),
  content: z.string().length(64),
  login: z.string().optional(),
  config: z.string().optional(),
})

async function identify(path: string) {
  let before: BigIntStats
  try {
    before = await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }
    throw error
  }
  if (!before.isFile() || before.nlink !== 1n || before.size > 4194304n) {
    throw new DiscoveryError('invalidProgram')
  }
  const verify = (s: BigIntStats) => {
    if (
      !s.isFile() ||
      s.nlink !== 1n ||
      s.ino !== before.ino ||
      s.dev !== before.dev ||
      s.ctimeNs !== before.ctimeNs ||
      s.mtimeNs !== before.mtimeNs ||
      s.size !== before.size ||
      s.uid !== before.uid ||
      s.gid !== before.gid ||
      s.mode !== before.mode
    ) {
      throw new DiscoveryError('changed')
    }
  }
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    verify(await handle.stat({ bigint: true }))
    const hash = createHash('sha256').update(`${before.mode}/${before.uid}/${before.gid}/`)
    let read = 0
    for await (const part of handle.createReadStream({ autoClose: false })) {
      read += part.length
      if (read > Number(before.size)) {
        throw new DiscoveryError('changed')
      }
      hash.update(part)
    }
    if (read !== Number(before.size)) {
      throw new DiscoveryError('changed')
    }
    verify(await handle.stat({ bigint: true }))
    verify(await lstat(path, { bigint: true }))
    return {
      content: hash.digest('hex'),
      legacy: [before.dev, before.ino, before.size, before.ctimeNs].join(':'),
    }
  } finally {
    await handle.close()
  }
}

// 保持 v1 登记和成员授权可读。首次升级把当时的文件标记与内容摘要绑定，
// 只有两个文件都匹配时才能沿用旧标记。能否启动仍由登记中的完整回执决定。
export function desktopFiles(db: DatabaseSync, cipher: () => Cipher, directory: string) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS desktop_file_keys(ref TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT'
  )
  const lookup = db.prepare('SELECT data FROM desktop_file_keys WHERE ref=?')
  const insert = db.prepare('INSERT INTO desktop_file_keys(ref,data) VALUES(?,?)')
  return async (ref: string) => {
    const [login, config] = await Promise.all(
      ['auth.json', 'config.toml'].map((file) => identify(join(directory, file)))
    )
    const content = createHash('sha256')
      .update(JSON.stringify([login?.content, config?.content]))
      .digest('hex')
    const row = lookup.get(ref)
    if (!row) {
      const initial = { ref, content, login: login?.legacy, config: config?.legacy }
      insert.run(ref, cipher().seal(JSON.stringify(initial)))
      return initial
    }
    const saved = binding.parse(JSON.parse(cipher().open(Buffer.from(row.data as Uint8Array))))
    if (saved.ref !== ref) {
      throw new DiscoveryError('changed')
    }
    if (saved.content === content) {
      return saved
    }
    return { login: login?.content, config: config?.content }
  }
}
