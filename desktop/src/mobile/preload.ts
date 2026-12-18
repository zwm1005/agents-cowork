import { contextBridge, ipcRenderer } from 'electron'
contextBridge.exposeInMainWorld('phone', {
  action: (input: unknown) => ipcRenderer.invoke('phone-action', input),
  onChange: (callback: () => void) => {
    ipcRenderer.on('phone-changed', () => callback())
  },
})
