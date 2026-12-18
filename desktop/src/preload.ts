import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge } from './protocol'
import type { DispatchEvent } from './dispatch'
const api: Bridge = {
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
  phoneState: () => ipcRenderer.invoke('phone-state'),
  phoneDecision: (decision) => ipcRenderer.invoke('phone-decision', decision),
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
  codexProxy: (automatic) => ipcRenderer.invoke('codex-proxy', automatic),
  saveCodexProxy: (choice) => ipcRenderer.invoke('save-codex-proxy', choice),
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
  roomAllow: (id, devices, local, workdir, autoRead) =>
    ipcRenderer.invoke('roomAllow', { id, devices, local, workdir, autoRead }),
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
