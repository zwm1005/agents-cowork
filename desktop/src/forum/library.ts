import { randomUUID } from 'node:crypto'
import { safeAutoReply } from '../auto-reply'
import { directoryKey } from '../agents/desktop-store'
import type { ManagedGroup } from '../agents/management'
import type { ForumStore, StoredProject } from './store'
import {
  libraryCommand,
  providers,
  desktops,
  type Desktop,
  type DesktopState,
  type Catalog,
  type LibraryResult,
  type Project,
} from './catalog'
import { isProvider, ModelConnections } from './models'

type Options = {
  groups: () => ManagedGroup[]
  tools: () => { id: string; label: string; groupSupport?: 'none' | 'local' | 'both' }[]
  installed: () => string[]
  diagnose?: () => Promise<import('./catalog').Check>
  dispatchEnabled?: () => boolean
  desks?: () => DesktopState[]
  bind?: (id: Desktop, enable: boolean) => Promise<void>
  choose: () => Promise<string | undefined>
  confirm: (title: string, detail: string) => Promise<boolean>
  trial: (p: StoredProject, text: string, check: () => void) => Promise<string | undefined>
  changed: (groups: string[]) => void
}
class InputError extends Error {}
function requireValue(value: unknown, message = '配置已变化，请刷新后重试。'): asserts value {
  if (!value) {
    throw new InputError(message)
  }
}
function publicProject({ directory, rooms, ...p }: StoredProject): Project {
  return { ...p, rooms: rooms.map(({ room, active }) => ({ room, active })) }
}
export class Library {
  private picked?: { root: string; key: string }
  constructor(
    private db: ForumStore,
    private models: ModelConnections,
    private env: Options
  ) {}
  private catalog(): Catalog {
    return {
      installed: this.env.installed(),
      desktops: this.env.desks?.(),
      projects: this.db.projects().map(publicProject),
      cloud: this.models.list(),
    }
  }
  private project(id: string, revision: string) {
    const p = this.db.projects().find((p) => p.id === id)
    requireValue(p && p.revision === revision)
    return p
  }
  private toolName(tool: string) {
    if (tool === 'codex') {
      return 'Codex'
    }
    const desk = this.env.desks?.().find((d) => d.id === tool && d.registered)
    if (desk) {
      return desktops[desk.id] + ' 桌面版'
    }
    if (isProvider(tool)) {
      return this.models.list().some((t) => t.provider === tool) ? providers[tool].name : undefined
    }
    return this.env.tools().find((a) => a.id === tool)?.label
  }
  private validate(
    p: StoredProject,
    groups: { room: string; revision: number }[],
    old?: StoredProject
  ) {
    const list = this.db.projects().filter((row) => row.id !== p.id)
    const cards = this.env.groups()
    requireValue(list.length < 128, '最多保留 128 个项目 Agent。')
    requireValue(directoryKey(p.root) === p.directory, '目录已变更，请重新选择。')
    requireValue(this.toolName(p.tool), '请先在 AI 工具中配置所选工具。')
    requireValue(new Set(groups.map((g) => g.room)).size === groups.length)
    for (const { room, revision } of groups) {
      const card = cards.find((g) => g.id === room)
      requireValue(card && card.revision === revision)
      requireValue(
        card.mode === 'read' ||
          (card.personal && card.mode === 'local') ||
          old?.rooms.some((g) => g.room === room),
        '暂停执行的群暂时不能加入。'
      )
      const others = list.filter((row) => row.rooms.some((g) => g.room === room))
      requireValue(others.length < 8, '同一群每台电脑最多加入 8 个项目 Agent。')
      requireValue(
        !others.some((o) => o.name.toLowerCase() === p.name.toLowerCase()),
        '该群已有同名的本机 Agent。'
      )
    }
    if (old) {
      this.project(old.id, old.revision)
    }
  }
  private affected(tool: string) {
    const names = this.db
      .projects()
      .filter((p) => p.tool === tool)
      .map((p) => p.name)
    return names.length ? '\n受影响的 Agent：' + names.join('、') : ''
  }
  async call(raw: unknown): Promise<LibraryResult> {
    try {
      const cmd = libraryCommand.parse(raw)
      let message: string | undefined
      let savedId: string | undefined
      if (cmd.op === 'join') {
        const check = () => {
          const group = this.env.groups().find((g) => g.id === cmd.room)
          requireValue(group && group.revision === cmd.revision)
          requireValue(
            group.mode === 'read' || (group.personal && group.mode === 'local'),
            '本群暂时不能添加 Agent。'
          )
          const current = this.db.profiles(cmd.room)
          requireValue(
            current.length + cmd.projects.length <= 8,
            '本机在同一群最多加入 8 个 Agent。'
          )
          const names = new Set(current.map((p) => p.name.toLowerCase()))
          const rows = cmd.projects.map(({ id, revision }) => {
            const p = this.project(id, revision)
            const support = this.env.tools().find((t) => t.id === p.tool)?.groupSupport
            requireValue(
              support !== 'none' &&
                (support !== 'local' || (group.personal && group.mode === 'local')),
              '当前工具不支持本群的执行模式。'
            )
            requireValue(
              p.enabled && this.toolName(p.tool) && directoryKey(p.root) === p.directory,
              '请检查 Agent 开关、工具和工作目录。'
            )
            requireValue(
              !p.rooms.some((g) => g.room === cmd.room) && !names.has(p.name.toLowerCase()),
              '存在重复或同名 Agent。'
            )
            names.add(p.name.toLowerCase())
            return {
              ...p,
              revision: randomUUID(),
              rooms: [...p.rooms, { room: cmd.room, active: true, token: randomUUID() }],
            }
          })
          return { group, rows }
        }
        const { group, rows } = check()
        const summary = rows
          .map((p) => p.name + ' · ' + this.toolName(p.tool) + '\n' + p.root)
          .join('\n')
        requireValue(
          await this.env.confirm(
            '加入「' + group.title + '」？',
            summary +
              '\n仅使用本群已有授权，不复制其他群的权限。' +
              (group.personal
                ? '本地模式下可在确认后执行项目任务。'
                : '群成员可查看公开资料并向可用 Agent 提问。')
          ),
          '已取消添加。'
        )
        this.db.putMembers(check().rows)
        this.env.changed([cmd.room])
        return { catalog: this.catalog() }
      }
      if (cmd.op === 'times') {
        const ids = new Set(this.env.groups().map((g) => g.id))
        return { times: this.db.recentTimes().filter((row) => ids.has(row.room)) }
      }
      if (cmd.op === 'diagnose') {
        requireValue(this.env.diagnose, '当前版本不支持自检。')
        return { check: await this.env.diagnose() }
      }
      if (cmd.op === 'directory') {
        const root = await this.env.choose()
        this.picked = root ? { root, key: directoryKey(root) } : undefined
        return { path: root }
      }
      if (cmd.op === 'desktop') {
        requireValue(this.env.bind, '桌面接单未启用。')
        requireValue(
          !cmd.enable || this.env.dispatchEnabled?.() !== false,
          '请先在设置中开启本机 MCP 协作。'
        )
        requireValue(
          await this.env.confirm(
            cmd.enable
              ? '复制 ' + desktops[cmd.id] + ' 的本机连接配置？'
              : '撤销 ' + desktops[cmd.id] + ' 桌面接单？',
            cmd.enable
              ? '仅在这台电脑的可信助手中导入。配置包含本机连接信息，请勿发送给其他人。每次群问答仍需本机确认。'
              : '未完成的等待将取消，CLI 和其他工具不受影响。' + this.affected(cmd.id)
          ),
          '操作已取消。'
        )
        await this.env.bind(cmd.id, cmd.enable)
        this.env.changed(
          this.db
            .projects()
            .filter((p) => p.tool === cmd.id)
            .flatMap((p) => p.rooms.map((g) => g.room))
        )
        message = cmd.enable
          ? '已复制。请导入桌面助手的 MCP 配置，再让助手调用 cowork_wait。'
          : '已撤销连接。'
      } else if ('provider' in cmd) {
        if (cmd.op === 'test') {
          requireValue(
            await this.env.confirm(
              '向' + providers[cmd.provider].name + '发送测试消息？',
              '只发送“只回复 OK。”，可能产生模型调用费用。'
            ),
            '已取消测试。'
          )
        }
        if (
          cmd.op === 'enableCloud' &&
          this.models.list().some((c) => c.provider === cmd.provider && c.enabled) &&
          this.affected(cmd.provider)
        ) {
          requireValue(
            await this.env.confirm(
              '停用' + providers[cmd.provider].name + '连接？',
              '使用此工具的 Agent 将暂时无法接单。' + this.affected(cmd.provider)
            ),
            '已取消停用。'
          )
        }
        if (cmd.op === 'removeCloud') {
          requireValue(
            await this.env.confirm(
              '删除' + providers[cmd.provider].name + '连接？',
              '删除本机凭据。使用此服务的项目 Agent 将暂停。' + this.affected(cmd.provider)
            ),
            '已取消删除。'
          )
        }
        const impacted = this.db.projects().filter((p) => p.tool === cmd.provider)
        try {
          await this.models.change(cmd)
        } catch (error) {
          if (cmd.op === 'test') {
            this.env.changed(impacted.flatMap((p) => p.rooms.map((g) => g.room)))
            return {
              catalog: this.catalog(),
              error: '连接测试未通过，请核对模型、凭据和网络代理。',
            }
          }
          throw error
        }
        if (cmd.op === 'removeCloud') {
          for (const p of impacted) {
            this.db.putProject({ ...p, revision: randomUUID(), enabled: false })
          }
        }
        this.env.changed(impacted.flatMap((p) => p.rooms.map((g) => g.room)))
        message =
          cmd.op === 'test'
            ? '连接测试通过。'
            : cmd.op === 'cloud'
              ? '已保存，请测试连接。'
              : '已更新云端连接。'
      } else if (cmd.op === 'save') {
        const old = cmd.previous && this.project(cmd.previous.id, cmd.previous.revision)
        const directory =
          old?.root === cmd.root
            ? old.directory
            : this.picked?.root === cmd.root
              ? this.picked.key
              : undefined
        requireValue(directory, '请用本机目录选择框选取工作目录。')
        requireValue(
          safeAutoReply(cmd.name) === cmd.name &&
            (!cmd.about || safeAutoReply(cmd.about) === cmd.about),
          '名称或简介含敏感信息。'
        )
        const p: StoredProject = {
          id: old?.id ?? randomUUID(),
          revision: randomUUID(),
          name: cmd.name,
          avatar: cmd.avatar,
          about: cmd.about || undefined,
          root: cmd.root,
          directory,
          enabled: cmd.enabled,
          tool: cmd.tool,
          ...(cmd.tool === 'codex' && cmd.preview ? { preview: true } : {}),
          rooms: cmd.groups.map(({ room }) => ({
            room,
            active: old?.rooms.find((g) => g.room === room)?.active ?? true,
            token: randomUUID(),
          })),
        }
        this.validate(p, cmd.groups, old)
        const cards = this.env.groups()
        if (p.rooms.length) {
          const names = p.rooms
            .map((link) => cards.find((g) => g.id === link.room)!.title)
            .join('、')
          const detail = [
            p.root,
            '工具：' + this.toolName(p.tool),
            '加入群：' + names,
            p.tool === 'codex'
              ? p.preview
                ? '只读模式仅发送本次预览过的资料，不附加工具。'
                : '只读模式按问题提取相关代码片段，仅可使用提问所在群授权的只读工具。'
              : '本次绑定不授权使用群工具。支持的文字请求需在本机逐次确认。',
            ...(p.rooms.some((g) => cards.some((c) => c.id === g.room && c.personal))
              ? ['个人群使用本地模式时，确认后可在选定项目目录执行。']
              : []),
            '名称、头像和简介在开启协作后对同群成员可见。',
          ].join('\n')
          requireValue(
            await this.env.confirm('保存「' + p.name + '」的群设置？', detail),
            '已取消保存。'
          )
          this.validate(p, cmd.groups, old)
        }
        this.db.putProject(p)
        savedId = p.id
        this.picked = undefined
        this.env.changed([...(old?.rooms ?? []), ...p.rooms].map((g) => g.room))
      } else if (cmd.op !== 'catalog') {
        const p = this.project(cmd.id, cmd.revision)
        if (cmd.op === 'try') {
          const check = () => {
            this.project(p.id, p.revision)
            requireValue(directoryKey(p.root) === p.directory)
          }
          check()
          requireValue(safeAutoReply(cmd.text) === cmd.text, '请先移除试运行文字中的敏感信息。')
          const answer = await this.env.trial(p, cmd.text, check)
          return { message: answer, run: !answer }
        }
        if (cmd.op === 'delete') {
          requireValue(
            await this.env.confirm(
              '删除「' + p.name + '」？',
              '它会退出所有已加入的群。项目文件、历史消息和 AI 工具配置将保留。'
            ),
            '已取消删除。'
          )
          this.project(p.id, p.revision)
          this.db.removeProject(p.id)
        } else {
          if (!p.enabled) {
            requireValue(directoryKey(p.root) === p.directory && this.toolName(p.tool))
          }
          this.db.putProject({
            ...p,
            enabled: !p.enabled,
            revision: randomUUID(),
            rooms: p.rooms.map((g) => ({ ...g, token: randomUUID() })),
          })
        }
        this.env.changed(p.rooms.map((g) => g.room))
      }
      return { catalog: this.catalog(), message, ...(savedId ? { savedId } : {}) }
    } catch (error) {
      return {
        error:
          error instanceof InputError
            ? error.message
            : '操作未完成，请核对目录、模型、凭据或本机连接状态。',
      }
    }
  }
}
