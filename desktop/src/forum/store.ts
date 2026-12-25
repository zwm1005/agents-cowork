import { randomUUID } from 'node:crypto'
import type { Project, Connection, Provider } from './catalog'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync } from 'node:fs'
import type { Cipher } from '../tasks/store'
import type { Page, Summary, Question, Answer } from './wire'
export type StoredProject = Omit<Project, 'rooms'> & {
  directory: string
  rooms: { room: string; active: boolean; token: string }[]
}
export type CloudEntry = Connection & { token: string }
export type Membership = {
  preview?: boolean
  project?: string
  paused?: boolean
  avatar?: Project['avatar']
  tool?: string
  id: string
  name: string
  about?: string
  root: string
  directory: string
  enabled: boolean
}
export type Post = Question | Answer

// 私信历史与公开问答分别保存。每次落盘同时记录收件人，重启只能继续投递，不能重新执行。
export class ForumStore {
  private db: DatabaseSync
  constructor(
    path: string,
    private cipher: () => Cipher
  ) {
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') {
      chmodSync(path, 0o600)
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS desk_binding(id TEXT PRIMARY KEY,data BLOB NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS project_catalog(id TEXT PRIMARY KEY,data BLOB NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS model_connections(id TEXT PRIMARY KEY,data BLOB NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS forum_local_refs(room TEXT PRIMARY KEY,data BLOB NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS forum_profiles(room TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS forum_posts(
        room TEXT NOT NULL, author TEXT NOT NULL, id TEXT NOT NULL, topic TEXT NOT NULL,
        agent TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(room,author,id)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS forum_single_response ON forum_posts(room,topic,author,agent) WHERE agent<>'';
      CREATE INDEX IF NOT EXISTS forum_room ON forum_posts(room);
      CREATE TABLE IF NOT EXISTS forum_times(room TEXT NOT NULL,id TEXT NOT NULL,data BLOB NOT NULL,PRIMARY KEY(room,id)) STRICT;
      CREATE TABLE IF NOT EXISTS forum_delivery(
        room TEXT NOT NULL, peer TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(room,peer,id)
      ) STRICT;
    `)
  }
  private encode(room: string, id: string, value: unknown) {
    return this.cipher().seal(JSON.stringify({ room, id, value }))
  }
  private decode<T>(room: string, row: Record<string, unknown>) {
    const envelope = JSON.parse(this.cipher().open(Buffer.from(row.data as Uint8Array)))
    if (envelope.room !== room || envelope.id !== (row.id ?? 'profiles')) {
      throw Error('记录与群或消息编号不匹配')
    }
    return envelope.value as T
  }
  // 同名同路径也可能有不同的授权。逐条迁移，保留原群与收件令牌，不推断跨群关系。
  private migrated = false
  projects(): StoredProject[] {
    if (!this.migrated) {
      const old = this.db.prepare('SELECT room,data FROM forum_profiles').all()
      if (old.length) {
        this.transaction(() => {
          for (const row of old) {
            const room = String(row.room)
            for (const p of this.decode<Membership[]>(room, row)) {
              this.putProject({
                id: randomUUID(),
                revision: randomUUID(),
                root: p.root,
                directory: p.directory,
                name: p.name,
                about: p.about,
                avatar: '🤖',
                enabled: true,
                tool: 'codex',
                rooms: [{ room, active: p.enabled, token: p.id }],
              })
            }
          }
          this.db.exec('DELETE FROM forum_profiles')
        })
      }
      this.migrated = true
    }
    return this.db
      .prepare('SELECT id,data FROM project_catalog ORDER BY rowid')
      .all()
      .map((r) => this.decode<StoredProject>('library', r))
  }
  putMembers(rows: StoredProject[]) {
    this.transaction(() => {
      for (const row of rows) {
        this.putProject(row)
      }
    })
  }
  putProject(project: StoredProject) {
    this.db
      .prepare(
        'INSERT INTO project_catalog VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data'
      )
      .run(project.id, this.encode('library', project.id, project))
  }
  removeProject(id: string) {
    this.db.prepare('DELETE FROM project_catalog WHERE id=?').run(id)
  }
  connections() {
    return this.db
      .prepare('SELECT id,data FROM model_connections')
      .all()
      .map((r) => this.decode<CloudEntry>('model', r))
  }
  saveConnection(id: Provider, entry?: CloudEntry) {
    if (entry) {
      this.db
        .prepare('INSERT OR REPLACE INTO model_connections VALUES(?,?)')
        .run(id, this.encode('model', id, entry))
    } else {
      this.db.prepare('DELETE FROM model_connections WHERE id=?').run(id)
    }
  }
  // 只供个人群本机显示历史与草稿，绝不用于选择执行目标。
  private localRefs = new Map<string, Record<string, string>>()
  projectRefs(room: string, current: Record<string, string>) {
    let known = this.localRefs.get(room)
    if (!known) {
      const row = this.db.prepare('SELECT data FROM forum_local_refs WHERE room=?').get(room)
      known = row ? this.decode<Record<string, string>>('refs:' + room, row) : {}
    }
    if (Object.keys(current).some((ref) => known![ref] !== current[ref])) {
      known = { ...known, ...current }
      this.db
        .prepare('INSERT OR REPLACE INTO forum_local_refs VALUES(?,?)')
        .run(room, this.encode('refs:' + room, 'profiles', known))
    }
    this.localRefs.set(room, known)
    return known
  }
  profiles(room: string): Membership[] {
    return this.projects().flatMap((p) => {
      const link = p.rooms.find((r) => r.room === room)
      return link
        ? [
            {
              id: link.token,
              project: p.id,
              root: p.root,
              directory: p.directory,
              name: p.name,
              about: p.about,
              avatar: p.avatar,
              tool: p.tool,
              preview: p.preview,
              enabled: p.enabled && link.active,
              paused: !p.enabled,
            },
          ]
        : []
    })
  }
  addMember(room: string, p: Membership) {
    this.putProject({
      id: randomUUID(),
      revision: randomUUID(),
      root: p.root,
      directory: p.directory,
      name: p.name,
      about: p.about,
      avatar: p.avatar ?? '🤖',
      enabled: true,
      tool: p.tool ?? 'codex',
      rooms: [{ room, active: p.enabled, token: p.id }],
    })
  }
  membership(room: string, id: string, remove: boolean) {
    const project = this.projects().find((p) =>
      p.rooms.some((r) => r.room === room && r.token === id)
    )
    if (!project || (!remove && !project.enabled)) {
      throw Error('请在 Agent 管理中核对协作开关')
    }
    project.rooms = project.rooms.flatMap((r) =>
      r.room !== room ? [r] : remove ? [] : [{ room, active: !r.active, token: randomUUID() }]
    )
    this.putProject({ ...project, revision: randomUUID() })
  }
  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  add(room: string, post: Post, peers: string[]) {
    let fresh = false
    this.transaction(() => {
      const topic = post.kind === 'question' ? post.by + post.id : post.sender + post.question
      const result = this.db
        .prepare('INSERT OR IGNORE INTO forum_posts VALUES(?,?,?,?,?,?)')
        .run(
          room,
          post.by,
          post.id,
          topic,
          post.kind === 'answer' ? post.ref : '',
          this.encode(room, post.id, post)
        )
      fresh = !!result.changes
      if (fresh) {
        const insert = this.db.prepare('INSERT INTO forum_delivery VALUES(?,?,?)')
        for (const peer of peers) {
          insert.run(room, peer, post.id)
        }
      }
    })
    return fresh
  }
  get(room: string, author: string, id: string) {
    const row = this.db
      .prepare('SELECT id,data FROM forum_posts WHERE room=? AND author=? AND id=?')
      .get(room, author, id)
    return row ? this.decode<Post>(room, row) : undefined
  }
  cursor(room: string) {
    const row = this.db
      .prepare('SELECT rowid FROM forum_posts WHERE room=? ORDER BY rowid DESC LIMIT 2 OFFSET 499')
      .all(room)
    return row.length === 2 ? Number(row[0].rowid) : undefined
  }
  binding(id: string) {
    const row = this.db.prepare('SELECT id,data FROM desk_binding WHERE id=?').get(id)
    return row ? this.decode<string>('desktop', row) : undefined
  }
  bind(id: string, nonce?: string) {
    if (nonce) {
      this.db
        .prepare('INSERT OR REPLACE INTO desk_binding VALUES(?,?)')
        .run(id, this.encode('desktop', id, nonce))
    } else {
      this.db.prepare('DELETE FROM desk_binding WHERE id=?').run(id)
    }
  }
  answer(room: string, sender: string, question: string, by: string, ref: string) {
    const row = this.db
      .prepare('SELECT id,data FROM forum_posts WHERE room=? AND author=? AND topic=? AND agent=?')
      .get(room, by, sender + question, ref)
    return row ? this.decode<Answer>(room, row) : undefined
  }
  saveTime(room: string, summary: Summary) {
    const id = randomUUID()
    this.db
      .prepare('INSERT INTO forum_times VALUES(?,?,?)')
      .run(room, id, this.encode(room, id, summary))
    this.db
      .prepare(
        'DELETE FROM forum_times WHERE room=? AND rowid NOT IN (SELECT rowid FROM forum_times WHERE room=? ORDER BY rowid DESC LIMIT 500)'
      )
      .run(room, room)
  }
  recentTimes() {
    return this.db
      .prepare('SELECT room,id,data FROM forum_times ORDER BY rowid DESC LIMIT 100')
      .all()
      .map((r) => ({ ...this.decode<Summary>(String(r.room), r), room: String(r.room) }))
  }
  timings(room: string) {
    return this.db
      .prepare('SELECT id,data FROM forum_times WHERE room=? ORDER BY rowid DESC LIMIT 500')
      .all(room)
      .map((r) => this.decode<Summary>(room, r))
  }
  originals(room: string, posts: Post[]) {
    const missing = new Map<string, Question>()
    const ids = new Set(posts.map((p) => p.by + p.id))
    for (const post of posts) {
      if (post.kind !== 'answer') {
        continue
      }
      const key = post.sender + post.question
      if (ids.has(key) || missing.has(key)) {
        continue
      }
      const from = this.get(room, post.sender, post.question)
      if (from?.kind === 'question') {
        missing.set(key, from)
      }
    }
    return [...missing.values()]
  }
  page(room: string, before = Number.MAX_SAFE_INTEGER, search = '', size = 100): Page {
    const query = search.toLowerCase()
    const posts: Post[] = []
    let older: number | undefined
    // 保持正文加密，以不变的行号为游标。每轮限制解密量，搜索可继续下一页。
    const rows = this.db
      .prepare(
        'SELECT rowid,id,data FROM forum_posts WHERE room=? AND rowid<? ORDER BY rowid DESC LIMIT ?'
      )
      .all(room, before, (query ? 500 : size) + 1)
    for (const [i, r] of rows.entries()) {
      if (posts.length === size || i === 500) {
        older = Number(rows[i - 1].rowid)
        break
      }
      const post = this.decode<Post>(room, r)
      if (!query || post.text.toLowerCase().includes(query) || post.id.includes(query)) {
        posts.push(post)
      }
    }
    return { posts: posts.reverse(), older, originals: this.originals(room, posts) }
  }
  history(room: string) {
    return this.db
      .prepare('SELECT id,data FROM forum_posts WHERE room=? ORDER BY rowid DESC LIMIT 500')
      .all(room)
      .reverse()
      .map((r) => this.decode<Post>(room, r))
  }
  pending(room: string) {
    return Number(
      this.db.prepare('SELECT count(*) n FROM forum_delivery WHERE room=?').get(room)?.n
    )
  }
  // 各收件人轮流补发。先到的答复可能还在等待第三方发送原问题，不能堵住后续消息。
  private cursors = new Map<string, number>()
  outbox(room: string, self: string, peer: string) {
    const key = room + peer
    const read = this.db
      .prepare(`SELECT d.rowid AS seq,p.id,p.data FROM forum_delivery d JOIN forum_posts p ON p.room=d.room AND p.id=d.id AND p.author=?
      WHERE d.room=? AND d.peer=? AND d.rowid>? ORDER BY d.rowid LIMIT 5`)
    const cursor = this.cursors.get(key) ?? 0
    let rows = read.all(self, room, peer, cursor)
    if (cursor && rows.length === 0) {
      rows = read.all(self, room, peer, 0)
    }
    if (rows.length === 5) {
      this.cursors.set(key, Number(rows[4].seq))
    } else {
      this.cursors.delete(key)
    }
    return rows.map((r) => this.decode<Post>(room, r))
  }
  confirm(room: string, peer: string, id: string) {
    return !!this.db
      .prepare('DELETE FROM forum_delivery WHERE room=? AND peer=? AND id=?')
      .run(room, peer, id).changes
  }
  prune(room: string, members: string[]) {
    this.db
      .prepare(
        'DELETE FROM forum_delivery WHERE room=? AND peer NOT IN (SELECT value FROM json_each(?))'
      )
      .run(room, JSON.stringify(members))
  }
  forget(room: string) {
    this.localRefs.delete(room)
    for (const key of this.cursors.keys()) {
      if (key.startsWith(room)) {
        this.cursors.delete(key)
      }
    }
    const projects = this.projects()
    this.transaction(() => {
      for (const p of projects) {
        if (p.rooms.some((r) => r.room === room)) {
          this.putProject({
            ...p,
            revision: randomUUID(),
            rooms: p.rooms.filter((r) => r.room !== room),
          })
        }
      }
      for (const table of [
        'forum_times',
        'forum_delivery',
        'forum_posts',
        'forum_profiles',
        'forum_local_refs',
      ]) {
        this.db.prepare('DELETE FROM ' + table + ' WHERE room=?').run(room)
      }
    })
  }
  close() {
    this.db.close()
  }
}
