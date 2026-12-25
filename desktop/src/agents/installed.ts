import { homedir } from 'node:os'
import { accessSync, constants, statSync } from 'node:fs'
import { join, isAbsolute, delimiter } from 'node:path'

// 扫描只返回候选项，添加时另行确认真实路径。
export function installedPrograms(
  env = process.env,
  home = homedir(),
  platform = process.platform,
  foundPath?: (label: string, file: string) => void
) {
  const win = platform === 'win32'
  const folders = [
    join(home, '.local', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.qoder', 'bin'),
    join(home, '.codebuddy', 'bin'),
    ...(win ? [] : ['/opt/homebrew/bin', '/usr/local/bin']),
    ...(env.PATH ?? '').split(delimiter),
  ]
    .filter((s) => isAbsolute(s) && !s.startsWith('\\\\') && !s.startsWith('//'))
    .slice(0, 64)
  const apps: Record<string, string[]> = {
    'Codex CLI': ['codex'],
    'Claude Code': ['claude'],
    OpenCode: ['opencode'],
    Qoder: ['qoder', 'qodercli'],
    WorkBuddy: ['codebuddy'],
  }
  return Object.entries(apps).flatMap(([label, commands]) => {
    const found: string[] = []
    if (
      platform === 'darwin' &&
      [join(home, 'Applications'), '/Applications'].some((folder) => {
        try {
          return statSync(join(folder, label + '.app'), { throwIfNoEntry: false })?.isDirectory()
        } catch {
          return false
        }
      })
    ) {
      found.push(label + ' · Desktop')
    }
    if (
      commands.some((cmd) =>
        folders.some((folder) => {
          try {
            const file = join(folder, cmd + (win ? '.exe' : ''))
            accessSync(file, constants.X_OK)
            if (statSync(file).isFile()) {
              foundPath?.(label, file)
              return true
            }
            return false
          } catch {
            return false
          }
        })
      )
    ) {
      found.push(label)
    }
    return found
  })
}

export function detectedProgram(label: string) {
  let candidate: string | undefined
  installedPrograms(process.env, homedir(), process.platform, (name, path) => {
    if (name === label) {
      candidate = path
    }
  })
  return candidate
}
