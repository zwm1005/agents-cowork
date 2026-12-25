import { mcpServers, mcpCatalog, verifyMcpGrant } from './read-mcp'
import { detectedProgram } from './installed'
import { realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { proxyChoice, type ProxyAgent } from '../proxy-address'
import { legacyLimit, groupPermits, type RoomCard } from '../protocol'
import { desktopRuntime, type DesktopOptions } from './desktop-runtime'
import { parseCommand } from './ipc'
import { legacyChange, type Change as LegacyChange } from './group-management'
import { scopeOf } from './ledger'
import type { AgentCommand, AgentResponse, AgentState, ManagedAgent } from './management'
import type { DiscoveredAgent } from './a2a/card'
import { active } from './runs'
import { ownerKey } from './journal'
import { programProxy } from './proxy'

function describe({ name, endpoint, cardUrl, version, skills }: DiscoveredAgent) {
  return { name, endpoint, cardUrl, version, skills: skills.map((skill) => skill.name) }
}
function errorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  // 仅透出本机固定的说明。协议报文、Zod 输入、系统错误、命令参数都不能回显。
  if (/^[\p{Script=Han}，。、：？（） ]{2,100}$/u.test(message)) {
    return message
  }
  return '操作未完成，请核对配置、检测状态和当前授权'
}
export function createDesktopAgents(o: DesktopOptions) {
  const {
    owner,
    rollout,
    settings,
    programs,
    entries,
    entry,
    auth,
    remote,
    store,
    service,
    ledger,
    groups,
    policy,
    phones,
    router,
    revokeRoom,
    invalidate,
    disable,
    trial,
    close,
    startup,
    checkNewBuiltin,
    reviewedText,
    checkReader,
    waitForCheck,
  } = desktopRuntime(o)
  const chosen = new Map<string, string>()
  const switched = (room: string) => policy.status(room) !== 'unmigrated'
  function forget(room: string) {
    if (switched(room)) {
      revokeRoom(room)
      policy.clear(room)
    }
  }
  function sync(room: string, changed = false) {
    if (policy.status(room) === 'active') {
      if (changed) {
        const limit = legacyLimit(o.rooms.get(room).directory)
        for (const { principal, target } of policy.snapshot(room).members) {
          if (
            target &&
            !groupPermits(limit, target.mode, target.mode === 'groupRead' && !!target.mcp)
          ) {
            invalidate(room, principal)
          }
        }
      }
      policy.syncMembers(room)
    }
  }
  function valid(room: string, principal: string, revision?: number) {
    if (!switched(room)) {
      return revision === undefined
    }
    const ctx = policy.context(room, principal)
    policy.grant(ctx)
    return revision === ctx.grantRevision
  }
  function status(row: ReturnType<typeof ledger.lookup>) {
    try {
      return remote.client.status(scopeOf(row), row.runId)
    } catch {
      return
    }
  }
  function desktopChoice(agent: ProxyAgent) {
    try {
      return o.desktopProxy && proxyChoice(o.desktopProxy.read(agent), agent)
    } catch {
      // 损坏的桌面配置仍允许重新保存，不影响其他实例的设置页。
    }
  }
  function canChange(agentRef: string, bound: ReturnType<typeof auth.read>) {
    if (bound.status === 'verified' && remote.client.hasActive(agentRef, bound)) {
      throw Error('请先完成或取消当前远程任务，再修改连接配置')
    }
  }
  function view(row: ReturnType<typeof entry>): ManagedAgent {
    const { agentRef, revision, status, enabled, canDelegate, features, definition: d } = row
    const { label, kind, source } = d
    const base = {
      agentRef,
      revision,
      status,
      enabled,
      canDelegate,
      features,
      label,
      kind,
      source,
      retrying: row.recoverable,
    }
    if (d.source === 'remote') {
      const bound = auth.read(d.bindingRef)
      return {
        ...base,
        proxy: bound.proxy,
        version: bound.discovery.version,
        remote: { ...describe(bound.discovery), alias: bound.alias, status: bound.status },
        canDelegate: canDelegate && bound.status === 'verified',
      }
    }
    let workspace: string | undefined
    try {
      workspace = store.workspace(agentRef)
    } catch {
      // 目录被替换时不得继续委托，仍可重新选择或删除实例。
    }
    const details = row.version ? programs.details(agentRef) : undefined
    const desktopProxy = d.source === 'desktop' ? desktopChoice(d.kind) : undefined
    return {
      ...base,
      workspace,
      qualification: details?.qualification,
      claudeRoute: details?.claudeRoute,
      claudeGatewayReady: details?.claudeGatewayReady,
      version: details?.version ?? row.version,
      networkRef: d.networkRef === 'pending-proxy' ? 'codex' : d.networkRef,
      proxyUnreadable: d.source === 'desktop' && !!o.desktopProxy && !desktopProxy,
      proxy:
        d.source === 'desktop'
          ? desktopProxy
          : d.networkRef === 'direct'
            ? (d.proxy ?? { mode: 'off' })
            : undefined,
      path: 'path' in d ? d.path : undefined,
      args: 'args' in d ? d.args : undefined,
    }
  }
  function review() {
    const labels = new Map(entries().map((row) => [row.agentRef, row.definition.label]))
    labels.set('legacy.codex', '旧群 Codex')
    labels.set('legacy.dsh', '旧群 DeepSeek Harness')
    try {
      return o.workspaces.review().map(({ id, instanceId, startedAt, pid }) => ({
        id,
        label: labels.get(instanceId) ?? '本机工作区任务',
        at: startedAt,
        pid,
      }))
    } catch {
      // 旧手机宿主和损坏的协调库均不能授予手动解锁权。
      return []
    }
  }
  async function state(panel = false): Promise<AgentState> {
    const phone = await phones.state()
    const outbound = store.outbound()
    const runs = ledger.recent(status)
    if (!outbound) {
      for (const run of runs) {
        run.canSupplement = false
      }
    }
    return {
      rollout,
      agents: entries().map(view),
      holds: review(),
      phone,
      groups: panel
        ? o.rooms
            .groupCards()
            .map(({ id, title, root, personal, mode, revision, mcp, harness }) => ({
              id,
              title,
              root,
              personal,
              mode,
              revision,
              mcp,
              agentRef:
                mode === 'off'
                  ? undefined
                  : entries().find(
                      (e) =>
                        e.definition.source === 'desktop' &&
                        e.definition.kind === (mode === 'local' && harness ? 'dsh' : 'codex')
                    )?.agentRef,
            }))
        : groups.list(),
      outbound,
      inboundRunning: o.inboundRunning?.() ?? false,
      approvals: [...ledger.pending.values()],
      runs,
    }
  }
  async function edit(c: AgentCommand | LegacyChange) {
    switch (c.op) {
      case 'confirmStopped': {
        const item = review().find((row) => row.id === c.id)
        if (
          !item ||
          !(await o.confirm(
            '确认所有后台写入均已停止？',
            item.label +
              ' · ' +
              new Date(item.at).toLocaleString('zh-CN') +
              ' · 宿主进程 ' +
              item.pid +
              '\n请先在本机核实程序和子进程都已停止。解除占用后，等待的任务将可以继续写入。此操作不会重发原任务。'
          ))
        ) {
          throw Error('未解除工作区占用')
        }
        if (!o.workspaces.confirmStopped(item.id)) {
          throw Error('占用状态已变化，请刷新')
        }
        break
      }
      case 'register': {
        if (!rollout.programs) {
          throw Error('独立程序已暂停')
        }
        const { agentRef, kind, source, label, path, networkRef, args } = c
        const old = agentRef ? entry(agentRef) : undefined
        if (old && (old.definition.source === 'desktop' || old.definition.source === 'remote')) {
          throw Error('该实例不能改为独立程序')
        }
        if (
          networkRef !== 'direct' ||
          (old &&
            'networkRef' in old.definition &&
            old.definition.networkRef !== 'direct' &&
            !c.proxy)
        ) {
          throw Error('请为此程序单独选择网络代理')
        }
        const proxy = programProxy(
          c.proxy ??
            (old && 'proxy' in old.definition ? old.definition.proxy : undefined) ?? { mode: 'off' }
        )
        const existing = old && 'path' in old.definition && old.definition.path === path
        if (!existing && chosen.get('program') !== path) {
          const preset =
            source === 'cli'
              ? kind === 'codex'
                ? 'Codex CLI'
                : 'Claude Code'
              : { opencode: 'OpenCode', qoder: 'Qoder', workbuddy: 'WorkBuddy', custom: '' }[source]
          const matches = () => {
            const file = detectedProgram(preset)
            return file && realpathSync(file) === path
          }
          if (
            old ||
            !preset ||
            !matches() ||
            !(await o.confirm(
              '确认接入 ' + preset + '？',
              '请核对自动检测到的程序路径，仅允许可信程序。\n' + path
            )) ||
            !matches()
          ) {
            throw Error('请用系统文件选择框选择程序')
          }
        }
        const definition = {
          kind,
          source,
          label,
          path,
          networkRef,
          proxy,
          ...(source === 'custom' ? { args: args ?? [] } : {}),
        }
        if (old) {
          const updated = settings.update(owner, old.agentRef, definition)
          if (old.revision !== updated.revision) {
            programs.forget(old.agentRef)
            disable(old.agentRef)
            if (
              !existing ||
              old.definition.kind !== kind ||
              old.definition.source !== source ||
              !isDeepStrictEqual(
                'args' in old.definition ? old.definition.args : undefined,
                definition.args
              )
            ) {
              store.select(old.agentRef)
            }
          }
        } else {
          settings.register(owner, definition)
        }
        chosen.delete('program')
        break
      }
      case 'setProxy': {
        const { agentRef, revision } = c
        const row = entry(agentRef)
        const d = row.definition
        if (row.revision !== revision) {
          throw Error('实例已变更，请刷新后重试')
        }
        if (d.source === 'remote') {
          const bound = auth.read(d.bindingRef)
          if (isDeepStrictEqual(bound.proxy, c.proxy)) {
            break
          }
          canChange(agentRef, bound)
          auth.setProxy(owner, bound, c.proxy)
          settings.invalidate(owner, agentRef)
        } else if (d.source === 'desktop') {
          if (!o.desktopProxy) {
            throw Error('桌面代理配置不可用')
          }
          const choice = proxyChoice(c.proxy, d.kind)
          if (isDeepStrictEqual(desktopChoice(d.kind), choice)) {
            break
          }
          o.desktopProxy.save(d.kind, choice)
          settings.invalidate(owner, agentRef)
        } else {
          if (!rollout.programs) {
            throw Error('独立程序已暂停')
          }
          const proxy = programProxy(c.proxy)
          if (d.networkRef === 'direct' && isDeepStrictEqual(d.proxy ?? { mode: 'off' }, proxy)) {
            break
          }
          settings.update(owner, agentRef, { ...d, networkRef: 'direct', proxy })
        }
        programs.forget(agentRef)
        disable(agentRef)
        break
      }
      case 'saveRemote': {
        const { agentRef, alias, label, token, discoveryRef } = c
        const old = agentRef ? entry(agentRef) : undefined
        if (
          (old && old.definition.source !== 'remote') ||
          label.includes(token) ||
          entries().some((row) => row.definition.label === label && row.agentRef !== agentRef)
        ) {
          throw Error('请使用独立且不含密钥的服务名称')
        }
        if (!old && entries().length >= 128) {
          throw Error('实例数量已达上限')
        }
        const replace =
          old?.definition.source === 'remote' ? auth.read(old.definition.bindingRef) : undefined
        if (old && replace) {
          canChange(old.agentRef, replace)
        }
        const bound = await auth.save(
          owner,
          { alias, discoveryRef, replace, proxy: c.proxy ?? replace?.proxy },
          () => {
            // 重新取卡期间可能有另一端刚提交任务。写入凭据前同步复核。
            if (old && replace) {
              canChange(old.agentRef, replace)
            }
            return token
          }
        )
        const definition = { kind: 'a2a', source: 'remote', label, bindingRef: bound.agentRef }
        if (old) {
          disable(old.agentRef)
          settings.setEnabled(owner, old.agentRef, false)
          settings.update(owner, old.agentRef, definition)
          settings.setEnabled(owner, old.agentRef, old.enabled)
        } else {
          try {
            settings.register(owner, definition)
          } catch (error) {
            auth.revoke(owner, bound)
            throw error
          }
        }
        break
      }
      case 'probe': {
        const background = waitForCheck(c.agentRef)
        if (background) {
          await background
          break
        }
        const before = entry(c.agentRef)
        if (
          before.definition.source !== 'desktop' &&
          before.definition.source !== 'remote' &&
          before.definition.networkRef !== 'direct'
        ) {
          throw Error('请为此程序单独选择网络代理')
        }
        if (!rollout.programs && !['desktop', 'remote'].includes(before.definition.source)) {
          throw Error('独立程序已暂停')
        }
        if (
          before.definition.source === 'remote' &&
          auth.read(before.definition.bindingRef).status !== 'verified'
        ) {
          throw Error('请先通过试运行验证凭据')
        }
        if (!before.version) {
          programs.forget(c.agentRef)
        }
        const after = await settings.probe(owner, c.agentRef)
        if (!after.version) {
          programs.forget(c.agentRef)
        }
        if (before.revision !== after.revision) {
          disable(c.agentRef)
        }
        break
      }
      case 'projectMode': {
        const { agentRef, revision, enabled } = c
        const row = entry(agentRef)
        const root = store.workspace(agentRef)
        const check = () => {
          const current = entry(agentRef)
          const mode = programs.details(agentRef)?.qualification?.project
          if (
            !rollout.programs ||
            !rollout.writes ||
            !current.canDelegate ||
            current.revision !== revision ||
            current.definition.source !== 'cli' ||
            mode === undefined ||
            mode === enabled ||
            !root ||
            store.workspace(agentRef) !== root
          ) {
            throw Error('请先验证程序、账号和工作区，再切换执行模式')
          }
        }
        check()
        if (
          !(await o.confirm(
            enabled ? '开启项目模式？' : '切换为仅文字？',
            row.definition.label +
              ' · ' +
              root +
              '\n将停止相关任务，原有群成员、手机授权及续聊全部失效。' +
              (enabled
                ? '\n项目模式仅本次启动有效。群任务由本机逐次审批文件操作，手机任务由发起设备逐次审批。'
                : '')
          ))
        ) {
          throw Error('已取消切换')
        }
        check()
        disable(agentRef)
        settings.invalidate(owner, agentRef)
        programs.projectMode(agentRef, enabled)
        const after = await settings.probe(owner, agentRef)
        if (!after.canDelegate || programs.details(agentRef)?.qualification?.project !== enabled) {
          programs.forget(agentRef)
          settings.invalidate(owner, agentRef)
          throw Error('运行环境已变化，未切换模式，请重新检测')
        }
        break
      }
      case 'remove': {
        const { definition } = entry(c.agentRef)
        if (definition.source === 'desktop') {
          throw Error('内置程序可停用')
        }
        disable(c.agentRef)
        if (definition.source === 'remote') {
          auth.revoke(owner, auth.read(definition.bindingRef))
        }
        store.select(c.agentRef)
        programs.forget(c.agentRef)
        settings.remove(owner, c.agentRef)
        break
      }
      case 'setEnabled': {
        const enabling = c.enabled && !entry(c.agentRef).enabled
        if (!c.enabled) {
          programs.forget(c.agentRef)
          disable(c.agentRef)
        }
        settings.setEnabled(owner, c.agentRef, c.enabled)
        if (enabling) {
          checkNewBuiltin(c.agentRef)
        }
        break
      }
      case 'setOutbound':
        store.setOutbound(c.enabled)
        if (!c.enabled) {
          // 停止所有新发送，保留原授权下查单和申请取消的通道。
          service.revoke((ctx) => ledger.byOwner(ownerKey(ctx))?.remote === true)
        }
        break
      case 'workspace': {
        const { agentRef, path } = c
        const row = entry(agentRef)
        if (chosen.get('workspace') !== path || row.definition.source === 'remote') {
          throw Error('请重新选择本地目录')
        }
        chosen.delete('workspace')
        disable(agentRef)
        if (row.definition.source === 'cli' || row.definition.source === 'opencode') {
          programs.forget(agentRef)
          settings.invalidate(owner, agentRef)
        }
        store.select(agentRef, path)
        break
      }
      case 'groupTools': {
        const card = o.rooms.list().find((item) => item.id === c.groupId)
        if (!card || card.revision !== c.revision || (c.mcp && card.mode !== 'read')) {
          throw Error('群权限已变化，请刷新')
        }
        if (c.mcp) {
          try {
            await verifyMcpGrant(o.codexHome, c.mcp)
          } catch {
            throw Error('只读工具已变化或不可用，请重新选择')
          }
        }
        o.rooms.setTools(c.groupId, c.revision, c.mcp)
        o.invalidate(c.groupId)
        break
      }
      case 'groupGrant':
        if (o.rooms.get(c.groupId).directory.policy?.kind) {
          throw Error('群权限已改为由群主统一设置')
        }
        if (c.mcp) {
          if (c.mode !== 'groupRead') {
            throw Error('仅只读分析可以选择工具')
          }
          try {
            await verifyMcpGrant(o.codexHome, c.mcp)
          } catch {
            throw Error('只读工具已变化或不可用，请重新选择')
          }
        }
        await groups.change(c)
        break
      case 'phoneGrant':
        if (!rollout.phone) {
          throw Error('手机助手接入已暂停')
        }
        await phones.update(c.update)
        break
      case 'trial':
        await trial(c.agentRef, c.text)
        break
      case 'decide':
      case 'cancel':
      case 'query':
      case 'supplement': {
        const row = ledger.lookup(c.runId)
        if (row.ctx.entry === 'phone') {
          throw Error('请在发起任务的手机上操作')
        }
        if (c.op === 'decide') {
          await service.decide(
            row.ctx.entry === 'local' ? row.ctx : owner,
            row.runId,
            c.approvalId,
            c.decision
          )
          break
        }
        const current = row.remote ? status(row) : undefined
        if (
          c.op === 'cancel' &&
          (!current || store.outbound()) &&
          active((await service.read(row.ctx, row.runId)).state)
        ) {
          await service.cancel(row.ctx, row.runId)
          break
        }
        if (!current) {
          throw Error('任务已结束或远程授权不可用')
        }
        if (c.op === 'supplement') {
          if (
            !store.outbound() ||
            row.ctx.entry !== 'local' ||
            !current.continuationRef ||
            row.ctx.grantRevision !== entry(row.agentRef).revision
          ) {
            throw Error('原任务无法继续')
          }
          await trial(row.agentRef, c.text, current.continuationRef)
          break
        }
        if (!current.canQuery) {
          throw Error('任务已结束或无法查询')
        }
        const result =
          c.op === 'cancel'
            ? await remote.client.cancel(scopeOf(row), row.runId)
            : await remote.client.get(scopeOf(row), row.runId)
        if (result.text && row.ctx.entry === 'local') {
          ledger.answer(row.runId, result.text)
        }
        break
      }
    }
  }
  const probing = new Map<string, Promise<void>>()
  let changes = Promise.resolve()
  async function call(value: unknown, panel = false): Promise<AgentResponse> {
    try {
      await startup
      const legacy = panel ? undefined : legacyChange.safeParse(value)
      const c = legacy?.success ? legacy.data : parseCommand(value)
      if (c.op === 'mcpServers' || c.op === 'mcpTools') {
        try {
          return c.op === 'mcpServers'
            ? { ok: true, mcpServers: mcpServers(o.codexHome) }
            : { ok: true, mcpCatalog: await mcpCatalog(o.codexHome, c.server) }
        } catch {
          return { ok: false, error: '无法读取只读工具，请核对本机服务配置和连接。' }
        }
      }
      if (c.op === 'detectProgram') {
        const file = detectedProgram(c.label)
        return { ok: true, path: file ? realpathSync(file) : undefined }
      }
      if (c.op === 'choose') {
        const selected = await o.choose(c.target)
        const path = selected ? realpathSync(selected) : undefined
        if (path) {
          chosen.set(c.target, path)
        }
        return { ok: true, path }
      }
      if (c.op === 'discover') {
        const { discoveryRef, expires, discovery } = await auth.discover(
          owner,
          c.address,
          undefined,
          c.proxy
        )
        return { ok: true, preview: { discoveryRef, expires, ...describe(discovery) } }
      }
      if (c.op !== 'status') {
        if (c.op === 'probe') {
          let active = probing.get(c.agentRef)
          if (!active) {
            active = changes.then(() => edit(c)).finally(() => probing.delete(c.agentRef))
            changes = active.catch(() => {})
            probing.set(c.agentRef, active)
          }
          await active
        } else if (c.op === 'decide' || c.op === 'cancel') {
          await edit(c)
        } else {
          const next = changes.then(() => edit(c))
          changes = next.catch(() => {})
          await next
        }
        o.changed()
      }
      return { ok: true, state: await state(panel) }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }
  return {
    // 桌面只暴露群设置，兼容旧授权库的管理接口不得注册到 IPC。
    reviewedText,
    projectTrial: (agentRef: string, text: string, root: string, validate: () => void) =>
      trial(agentRef, text, undefined, { root, validate }),
    projectTools: () =>
      entries()
        .filter((a) => a.definition.source !== 'desktop' || a.definition.kind !== 'codex')
        .map((a) => ({
          id: a.agentRef,
          label: a.definition.label,
          groupSupport:
            a.definition.source === 'remote'
              ? ('none' as const)
              : a.definition.source === 'desktop' ||
                  programs.details(a.agentRef)?.qualification?.project
                ? ('local' as const)
                : ('both' as const),
          personalVersion:
            rollout.programs &&
            rollout.writes &&
            a.enabled &&
            !!a.version &&
            (a.status === 'localOnly' || a.canDelegate) &&
            a.definition.source !== 'remote'
              ? String(a.revision)
              : undefined,
          // 仅文字、无项目模式、逐次本机确认。DSH 和远程 A2A 保留自己的权限及审批入口。
          version:
            rollout.programs &&
            rollout.writes &&
            a.enabled &&
            !!a.version &&
            (a.status === 'localOnly' || a.canDelegate) &&
            a.definition.source !== 'desktop' &&
            a.definition.source !== 'remote' &&
            !programs.details(a.agentRef)?.qualification?.project
              ? String(a.revision)
              : undefined,
        })),
    checkReader,
    readerRevision: () =>
      entries().find(
        (a) =>
          a.definition.source === 'desktop' &&
          a.definition.kind === 'codex' &&
          a.canDelegate &&
          a.features.includes('isolatedAnalysis')
      )?.revision,
    panel: (input: unknown) => call(input, true),
    call,
    phones,
    router,
    switched,
    valid,
    forget,
    sync,
    revokeRoom,
    decorate: (cards: RoomCard[]) => groups.decorate(cards),
    close,
  }
}
