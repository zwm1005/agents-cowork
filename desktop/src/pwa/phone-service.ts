import { AccessLost, connectCodex } from '../mobile/catalog'
import { Link, newKeys, type State, type DshReader } from './link'
import { RemoteTasks, type Runtime } from './remote'
import { Registry } from './registry'
import { runCodex } from './codex-runner'
import { hasSharedEndpoint } from './codex-shared'
import type { NetworkProvider } from '../codex-network'
import type { PhoneBridge } from './agent-bridge'
import { phoneWorkspaces } from '../agents/phone-workspace'

type Dsh = Runtime & { catalog: DshReader & Runtime['catalog'] }

// 两个平台共用身份、授权边界和反向通道。只有用户首次启用时才记录当前可读范围。
export async function openPhoneService(
  binary: string,
  home: string,
  dsh: Dsh | undefined,
  load: () => State | undefined,
  save: (state: State, create?: boolean) => void,
  checkOnly = false,
  getNetwork?: NetworkProvider,
  directory?: string,
  bridge?: PhoneBridge
) {
  let state = load()
  const codex = binary
    ? await connectCodex(binary, home, getNetwork).catch(() => undefined)
    : undefined
  if (!codex && !dsh && !bridge) {
    throw Error('未找到可用的助手')
  }
  const offline = async (): Promise<never> => {
    throw new AccessLost()
  }
  const catalog = codex?.catalog ?? {
    list: offline,
    snapshot: offline,
    history: offline,
    executionTarget: offline,
    validateTarget: offline,
  }
  try {
    if (!state) {
      const { owner, projects } = await catalog.list().catch((error) => {
        if (!dsh && !bridge) {
          throw error
        }
        return { owner: '', projects: [] }
      })
      if (!bridge && !projects.length && !(await dsh?.catalog.list())?.projects.length) {
        throw Error('没有可用的工作区')
      }
      state = {
        scope: { owner, projects: projects.map((p) => p.fingerprint) },
        ...newKeys(),
        devices: [],
      }
      save(state, true)
    }
    const tasks = new RemoteTasks(
      catalog,
      (input) => runCodex(input, getNetwork),
      binary,
      home,
      dsh,
      directory ? phoneWorkspaces(directory) : undefined
    )
    const link = new Link(
      state,
      save,
      catalog,
      tasks,
      dsh?.catalog,
      process.platform === 'darwin' ? () => hasSharedEndpoint(home) : undefined,
      bridge
    )
    const registry = new Registry(link, state.ip)
    if (!checkOnly) {
      registry.start()
    }
    return {
      state,
      catalog,
      link,
      tasks,
      registry,
      codex,
      close() {
        registry.close()
        bridge?.close()
        tasks.close()
        codex?.close()
      },
    }
  } catch (error) {
    bridge?.close()
    codex?.close()
    throw error
  }
}
