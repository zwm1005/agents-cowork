import { app } from 'electron'
import { join } from 'node:path'
import { findMacCodex } from '../mac-codex'
import { MobileWindow } from './window'

app.setName('CoWork Mobile')
app.setPath('userData', join(app.getPath('appData'), 'Agents CoWork Mobile'))
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  void app.whenReady().then(() => {
    const phone = new MobileWindow(
      process.env.CODEX_HOME || join(app.getPath('home'), '.codex'),
      () => findMacCodex(),
      app.getPath('userData')
    )
    app.on('second-instance', () => phone.open())
    app.on('window-all-closed', () => app.quit())
    app.once('before-quit', () => phone.stop())
    phone.open()
  })
}
