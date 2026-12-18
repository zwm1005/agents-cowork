import { reference } from './mobile/catalog'
import type { DshCatalog } from './mobile/dsh-catalog'
import type { Bridge, DshView } from './protocol'

// 只接受本进程为当前群生成的标识。历史预览不经过群消息、存档或模型，也不接受任意路径。
export async function browseDsh(
  query: Parameters<Bridge['dshBrowse']>[0],
  secret: string,
  resolve: () => Promise<{ catalog: DshCatalog }>
): Promise<DshView> {
  const runtime = await resolve().catch(() => undefined)
  if (!runtime) {
    return {
      kind: 'error',
      message:
        '请确认安装了官方 Windows 版 DeepSeek Harness，已在其中配置 API 密钥。自定义安装可设置 COWORK_DSH_EXE 后重启。',
    }
  }
  const { catalog } = runtime
  try {
    const { owner, projects, unavailable } = await catalog.list()
    const key = reference(secret, query.room)
    const id = (fingerprint: string) => reference(key, fingerprint)
    if (query.action === 'projects') {
      return {
        kind: 'projects',
        projects: projects.map((p) => ({ id: id(p.fingerprint), name: p.name, path: p.roots[0] })),
        unavailable: unavailable.length,
      }
    }
    const project = projects.find((p) => id(p.fingerprint) === query.project)
    if (!project) {
      return { kind: 'error', message: '工作区或凭据已变化，请刷新工作区。' }
    }
    if (query.action === 'select') {
      return { kind: 'select', path: project.roots[0] }
    }
    const scope = { owner, projects: [project.fingerprint] }
    if (query.action === 'threads') {
      const { threads, partial } = await catalog.snapshot(scope, key)
      return {
        kind: 'threads',
        threads: threads.map(({ id, title, updated }) => ({ id, title, updated })),
        partial,
      }
    }
    const page = await catalog.history(
      scope,
      key,
      reference(key, project.id),
      query.thread,
      query.cursor
    )
    return {
      kind: 'history',
      messages: page.turns.flatMap((turn) =>
        turn.messages.map((row) => ({
          label: row.user ? '用户' : row.activity ? '操作' : 'DeepSeek',
          text: row.text,
        }))
      ),
      next: page.next,
    }
  } catch {
    return {
      kind: 'error',
      message: '无法读取本地记录，请在 DeepSeek Harness 打开本地项目后刷新。',
    }
  }
}
