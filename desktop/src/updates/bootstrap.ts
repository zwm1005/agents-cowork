import { app } from 'electron'
import { watchLaunch } from './launch'
import { join, resolve } from 'node:path'
import { UpdateStore, type UpdateChannel } from './store'

declare const __UPDATES__: UpdateChannel | null
if (!app.isPackaged && process.env.DESK_TEST_HOME) {
  app.setPath('userData', resolve(process.env.DESK_TEST_HOME))
}
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  const base = app.getVersion()
  const channel = app.isPackaged ? __UPDATES__ : null
  const store = channel
    ? new UpdateStore(app.getPath('userData'), channel.publicKey, base, process.versions.electron)
    : undefined
  const selected = store?.select(true) ?? { version: base }
  const launch = watchLaunch(
    selected,
    () => store?.confirm(selected),
    () => {
      app.relaunch()
      app.exit(1)
    }
  )
  try {
    const entry = join(selected.directory ?? __dirname, 'application.cjs')
    const program: typeof import('../main') = require(entry)
    program.start(selected, store, channel?.token, launch.ready, launch.recover)
  } catch (error) {
    if (!launch.recover()) {
      throw error
    }
  }
}
