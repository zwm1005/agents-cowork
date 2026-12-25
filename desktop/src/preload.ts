import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge } from './protocol'
import type { DispatchEvent } from './dispatch'
const api: Bridge = {
  agents: (command) => ipcRenderer.invoke('agents', command),
  onAgentChange: (callback) => {
    const changed = (_event: unknown, value: { approval?: boolean }) => callback(value)
    ipcRenderer.on('agents-changed', changed)
    return () => {
      ipcRenderer.off('agents-changed', changed)
    }
  },
  cloud: {
    status: (refresh) => ipcRenderer.invoke('cloud-status', refresh),
    login: () => ipcRenderer.invoke('cloud-login'),
    logout: () => ipcRenderer.invoke('cloud-logout'),
    signal: (request) => ipcRenderer.invoke('cloud-signal', request),
    turn: () => ipcRenderer.invoke('cloud-turn'),
  },
  incomingAgent: (action) => ipcRenderer.invoke('incomingAgent', action),
  phoneEnable: () => ipcRenderer.invoke('phone-enable'),
  phoneInvite: (rotate) => ipcRenderer.invoke('phone-invite', rotate),
  phoneState: (refresh) => ipcRenderer.invoke('phone-state', refresh === true),
  phoneDecision: (decision) => ipcRenderer.invoke('phone-decision', decision),
  projects: (input) => ipcRenderer.invoke('projects', input),
  forum: (input) => ipcRenderer.invoke('forum', input),
  onForum(callback) {
    const handle = (_event: unknown, data: Parameters<typeof callback>[0]) => callback(data)
    ipcRenderer.on('forum-event', handle)
    return () => {
      ipcRenderer.off('forum-event', handle)
    }
  },
  onAnnouncement(callback) {
    const take = async (_event: unknown, key: string) => {
      const job = await ipcRenderer.invoke('announcement-take', key)
      if (job) {
        await ipcRenderer.invoke('announcement-done', { key, result: callback(job) })
      }
    }
    ipcRenderer.on('announcement-ready', take)
    return () => {
      ipcRenderer.off('announcement-ready', take)
    }
  },
  onPhoneOpen: (callback) => {
    const open = () => callback()
    ipcRenderer.on('phone-open', open)
    return () => {
      ipcRenderer.off('phone-open', open)
    }
  },
  readHistory: (room) => ipcRenderer.invoke('readHistory', room),
  persist: (room, items) => ipcRenderer.sendSync('persist', { room, items }) === true,
  runtime: () => ipcRenderer.invoke('runtime'),
  agentProxy: (agent, automatic) => ipcRenderer.invoke('agent-proxy', { agent, automatic }),
  preferences: (options) => ipcRenderer.invoke('preferences', options),
  onArrival: (cb) => {
    const receive = (_: unknown, value: Parameters<typeof cb>[0], jump: boolean) => cb(value, jump)
    ipcRenderer.on('arrival', receive)
    return () => {
      ipcRenderer.off('arrival', receive)
    }
  },
  activity: (data) => ipcRenderer.send('activity', data),
  onSettings: (cb) => {
    const f = (_event: unknown, action: 'net' | 'end') => cb(action)
    ipcRenderer.on('settingsOpen', f)
    return () => {
      ipcRenderer.off('settingsOpen', f)
    }
  },
  onVisibility: (cb) => {
    const f = (_: unknown, v: boolean) => cb(v)
    ipcRenderer.on('visibility', f)
    return () => {
      ipcRenderer.off('visibility', f)
    }
  },
  onDelivery: (cb) => {
    const f = (_: unknown, v: Parameters<typeof cb>[0]) => cb(v)
    ipcRenderer.on('delivery', f)
    return () => {
      ipcRenderer.off('delivery', f)
    }
  },
  groupWork: (room, command) => ipcRenderer.invoke('groupWork', { room, command }),
  archiveEnabled: (id) => ipcRenderer.invoke('archiveEnabled', id),
  archiveSync: (data) => ipcRenderer.invoke('archiveSync', data),
  archiveOpen: (id) => ipcRenderer.invoke('archiveOpen', id),
  dshBrowse: (query) => ipcRenderer.invoke('dshBrowse', query),
  chooseWorkdir: () => ipcRenderer.invoke('chooseWorkdir'),
  openThread: (id) => ipcRenderer.invoke('openThread', id),
  roomWorkspace: (id, path, harness) => ipcRenderer.invoke('roomWorkspace', { id, path, harness }),
  chooseCodex: (automatic) => ipcRenderer.invoke('chooseCodex', automatic),
  runAuto: (data) => ipcRenderer.invoke('runAuto', data),
  onAccepted: (cb) => {
    const f = (_e: unknown, data: Parameters<typeof cb>[0]) => cb(data)
    ipcRenderer.on('autoAccepted', f)
    return () => {
      ipcRenderer.off('autoAccepted', f)
    }
  },
  onNetwork: (cb) => {
    const f = () => cb()
    ipcRenderer.on('networkChanged', f)
    return () => {
      ipcRenderer.off('networkChanged', f)
    }
  },
  launchReady: () => ipcRenderer.invoke('launchReady'),
  launchFailed: () => ipcRenderer.invoke('launchFailed'),
  updateStatus: () => ipcRenderer.invoke('updateStatus'),
  setAutomaticUpdates: (enabled) => ipcRenderer.invoke('setAutomaticUpdates', enabled),
  checkUpdate: (version) => ipcRenderer.invoke('checkUpdate', version),
  restartForUpdate: () => ipcRenderer.invoke('restartForUpdate'),
  onUpdate: (cb) => {
    const listener = (_: unknown, state: Parameters<typeof cb>[0]) => cb(state)
    ipcRenderer.on('updateChange', listener)
    return () => {
      ipcRenderer.off('updateChange', listener)
    }
  },
  settings: (restoreSelfHosted) => ipcRenderer.invoke('settings', restoreSelfHosted),
  saveNet: (d) => ipcRenderer.invoke('saveNet', d),
  copy: (value) => ipcRenderer.invoke('copy', value),
  openMessageLink: (url) => ipcRenderer.invoke('openMessageLink', url),
  reset: (room) => ipcRenderer.invoke('reset', room),
  roomList: () => ipcRenderer.invoke('roomList'),
  roomRead: (id) => ipcRenderer.invoke('roomRead', id),
  roomSave: (room, activate) => ipcRenderer.invoke('roomSave', { room, activate }),
  roomAuto: (id, enabled) => ipcRenderer.invoke('roomAuto', { id, enabled }),
  roomForget: (id) => ipcRenderer.invoke('roomForget', id),
  mcpState: () => ipcRenderer.invoke('mcpState'),
  dispatchInfo: () => ipcRenderer.invoke('dispatchInfo'),
  setDispatch: (enable) => ipcRenderer.invoke('setDispatch', enable),
  onDispatch: (fn) => {
    const handler = (_: unknown, event: DispatchEvent) => {
      const data = fn(event)
      void ipcRenderer.invoke('dispatchResult', { nonce: event.nonce, data }).catch(() => {})
    }
    ipcRenderer.on('dispatch', handler)
    return () => {
      ipcRenderer.off('dispatch', handler)
    }
  },
}
contextBridge.exposeInMainWorld('desk', api)

// 主脚本加载中断时也允许在当前窗口重试，不重启后台服务。
window.addEventListener('DOMContentLoaded', () => {
  const retry = document.querySelector<HTMLButtonElement>('#startup button')
  if (retry) {
    retry.addEventListener('click', () => {
      void ipcRenderer.invoke('launchRetry').catch(() => {
        const message = document.querySelector('#startup p')
        if (message) {
          message.textContent = '请完全退出 Agents CoWork 后重新打开。'
        }
      })
    })
    setTimeout(() => {
      retry.disabled = false
    }, 5000)
  }
})
