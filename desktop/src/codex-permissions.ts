import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const ownerKey = 'electron-renderer-content-owner'
const selectionKey = 'permission-selection-by-host-id:local'
const modeKey = 'agent-mode-by-host-id'

// 只取当前桌面账号在 local 上的选择。旧版按主机记录模式，新版还支持命名权限配置。
function selection(get: (key: string) => unknown) {
  const current = get(selectionKey)
  if (current !== undefined) {
    return current
  }
  const modes = get(modeKey)
  if (modes && typeof modes === 'object' && 'local' in modes) {
    return { kind: 'agent-mode', agentMode: modes.local }
  }
}

function desktopSelection(home: string) {
  const file = join(home, '.codex-global-state.sqlite')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat) {
    if (!stat.isFile()) {
      return
    }
    const db = new DatabaseSync(file, { readOnly: true, timeout: 250 })
    try {
      // 同一快照内读取账号和权限，避免账号切换时混用。绝不扫描其他账号或最近会话。
      db.exec('BEGIN')
      const query = db.prepare('SELECT value FROM settings WHERE scope = ? AND key = ?')
      const read = (scope: string, key: string): unknown => {
        const row = query.get(scope, key)
        return typeof row?.value === 'string' ? JSON.parse(row.value) : undefined
      }
      const owner = read('global', ownerKey)
      const scope = owner === undefined ? 'atom' : ownerScope(owner)
      return scope ? selection((key) => read(scope, key)) : undefined
    } finally {
      db.close()
    }
  }
  // 迁移后旧 JSON 可能长期保留之前的完全访问设置。仅在没有 SQLite 时兼容旧版。
  const legacy = join(home, '.codex-global-state.json')
  if (!lstatSync(legacy, { throwIfNoEntry: false })?.isFile()) {
    return
  }
  const state = JSON.parse(readFileSync(legacy, 'utf8'))
  const scope = Object.hasOwn(state, ownerKey)
    ? ownerScope(state[ownerKey])
    : 'electron-persisted-atom-state'
  return scope ? selection((key) => state[scope]?.[key]) : undefined
}

function ownerScope(owner: unknown) {
  if (typeof owner === 'string' && owner.length > 0) {
    return 'electron-owner-atoms:' + owner
  }
}

// 对应 Codex 桌面端的新会话预设。没有显式选择或使用自定义配置时由 App Server
// 按项目解析 config.toml 和组织策略。消息、项目文件和其他会话不能指定桌面权限。
export function codexPermissions(home: string, config: Record<string, unknown>) {
  const selected = desktopSelection(home)
  if (!selected || typeof selected !== 'object' || !('kind' in selected)) {
    return {}
  }
  if (selected.kind === 'profile' && 'profileId' in selected) {
    const id = selected.profileId
    if (typeof id === 'string' && id.trim() && !id.startsWith(':')) {
      return { permissions: id }
    }
    return {}
  }
  if (selected.kind !== 'agent-mode' || !('agentMode' in selected)) {
    return {}
  }
  const workspace = {
    permissions: ':workspace',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  }
  switch (selected.agentMode) {
    case 'full-access':
      return {
        permissions: ':danger-full-access',
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
      }
    case 'read-only':
      return { ...workspace, permissions: ':read-only' }
    case 'auto':
      return workspace
    case 'guardian-approvals': {
      const review = { approvalPolicy: 'on-request', approvalsReviewer: 'guardian_subagent' }
      if (config.approval_policy == null || config.approval_policy === 'on-request') {
        if (config.sandbox_mode === 'read-only') {
          return { ...review, permissions: ':read-only' }
        }
        if (config.sandbox_mode === 'workspace-write') {
          return { ...review, sandbox: 'workspace-write' }
        }
      }
      return { ...review, permissions: ':workspace' }
    }
    case 'granular':
      return {
        ...workspace,
        approvalPolicy: {
          granular: {
            sandbox_approval: false,
            rules: false,
            skill_approval: false,
            request_permissions: true,
            mcp_elicitations: true,
          },
        },
      }
    default:
      return {}
  }
}
