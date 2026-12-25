import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { safeAutoReply } from '../auto-reply'
import { AnalysisError } from '../auto-errors'

export function selectedMaterials(root: string, files: string[]) {
  if (!files.length || files.length > 5) {
    throw new AnalysisError('arguments')
  }
  return files.map((file) => {
    const path = relative(root, file)
    try {
      if (
        !path ||
        isAbsolute(path) ||
        path
          .split(sep)
          .some(
            (s) =>
              s.startsWith('.') || /secret|credential|passwd|private.key|token|password/i.test(s)
          ) ||
        !/\.(?:md|txt|csv|ts|tsx|js|jsx|go|py|rs|java|kt|css|c|cpp|h)$/i.test(path) ||
        realpathSync.native(file) !== file
      ) {
        throw Error()
      }
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 256 * 1024 || stat.nlink !== 1) {
        throw Error()
      }
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)).trim()
      if (
        !raw ||
        /[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(path + raw) ||
        safeAutoReply(path) !== path ||
        safeAutoReply(raw.slice(0, 1200)) !== raw.slice(0, 1200) ||
        safeAutoReply(raw.slice(0, 1000)) !== raw.slice(0, 1000)
      ) {
        throw Error()
      }
      return path + '\n' + raw.slice(0, 1000)
    } catch {
      throw new AnalysisError('blocked')
    }
  })
}
