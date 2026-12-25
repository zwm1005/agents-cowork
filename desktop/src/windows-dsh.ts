import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 as path } from 'node:path'
import { promisify } from 'node:util'
import { DshCatalog } from './mobile/dsh-catalog'
import { runDsh } from './pwa/dsh-runner'
import type { NetworkProvider } from './codex-network'
import type { Runner } from './pwa/remote'
import { sameWindowsFolder } from './windows-codex'

const execute = promisify(execFile)
const product = 'DeepSeek Harness'
const exe = product + '.exe'
const local = (v?: string): v is string =>
  !!v && /^[a-z]:[\\/]/i.test(v) && !v.slice(2).includes(':')

// 只执行系统自带的 PowerShell 和固定脚本。文件名只经环境变量传递。
async function powershell(script: string, vars: Record<string, string> = {}) {
  const root = process.env.SystemRoot || process.env.WINDIR
  if (!local(root)) {
    throw Error('无法确认 Windows 系统目录')
  }
  const shell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const code =
    "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + script
  const { stdout } = await execute(
    shell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', code],
    {
      cwd: root,
      env: { ...process.env, ...vars },
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 16384,
    }
  )
  return stdout.trim()
}

async function registered() {
  const value = await powershell(String.raw`
Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation } |
  Select-Object -ExpandProperty InstallLocation
`)
  return value.split(/\r?\n/)
}

// Windows 的 stat.mode 不能描述文件权限。只接受当前用户的本地凭据，拒绝其他普通用户可写的安装或配置。
const verifyScript = String.raw`
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($me,'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$bin = Get-Item -LiteralPath $env:COWORK_VERIFY_EXE -Force
$archive = Join-Path $bin.DirectoryName 'resources\app.asar'
$auth = Join-Path $env:COWORK_VERIFY_HOME '.credentials.yaml'
foreach ($p in @($bin.DirectoryName,$bin.FullName,(Split-Path $archive),$archive,$env:COWORK_VERIFY_HOME,$auth)) {
  $file = Get-Item -LiteralPath $p -Force
  if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
  $acl = Get-Acl -LiteralPath $p
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -notin $trusted -or ($p -eq $auth -and $owner -notin @($me,'S-1-5-32-544'))) { throw 'owner' }
  foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($p -eq $auth -and $rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and ($rule.FileSystemRights -band 1)) {
      throw 'private'
    }
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
        ($rule.FileSystemRights -band 0xD0156) -and !($rule.PropagationFlags -band 2)) { throw 'permissions' }
  }
}
if ($env:COWORK_SAME_IMAGE -eq 'yes') {
  Write-Output 'verified'
  return
}
$s = Get-AuthenticodeSignature -LiteralPath $bin.FullName
if ($s.Status -eq 'Valid' -and $bin.VersionInfo.ProductName -eq 'DeepSeek Harness' -and
    $s.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false) -eq 'Hangzhou DeepSeek Artificial Intelligence Co., Ltd.') {
  Write-Output 'verified'
}
`

// Windows 在首次验证签名时可能联网查询证书状态。短期内仅复用同路径、同内容的签名结果，ACL 每次核验。
let trustedImage: { file: string; digest: string; expires: number } | undefined
async function executableHash(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function verified(file: string, home: string) {
  if (!lstatSync(file).isFile() || !sameWindowsFolder(realpathSync.native(file), file)) {
    return false
  }
  const digest = await executableHash(file)
  const same =
    trustedImage?.file === file &&
    trustedImage.digest === digest &&
    trustedImage.expires > Date.now()
  const result = await powershell(verifyScript, {
    COWORK_VERIFY_EXE: file,
    COWORK_VERIFY_HOME: home,
    COWORK_SAME_IMAGE: same ? 'yes' : 'no',
  })
  if (result !== 'verified') {
    return false
  }
  if (!same) {
    if (digest !== (await executableHash(file))) {
      return false
    }
    trustedImage = { file, digest, expires: Date.now() + 300000 }
  }
  return true
}

export async function findWindowsDsh(
  env: NodeJS.ProcessEnv,
  check: (file: string) => Promise<boolean>,
  registry = registered
) {
  const explicit = env.COWORK_DSH_EXE
  if (explicit) {
    if (
      local(explicit) &&
      path.basename(explicit).toLowerCase() === exe.toLowerCase() &&
      (await check(explicit))
    ) {
      return explicit
    }
    throw Error('请检查 COWORK_DSH_EXE 指定的官方 DeepSeek Harness.exe')
  }
  const folders: string[] = []
  if (local(env.LOCALAPPDATA)) {
    folders.push(path.join(env.LOCALAPPDATA, 'Programs', product))
  }
  if (local(env.ProgramFiles)) {
    folders.push(path.join(env.ProgramFiles, product))
  }
  const tried = new Set<string>()
  for (const group of [async () => folders, registry]) {
    for (const folder of await group()) {
      if (!local(folder)) {
        continue
      }
      const file = path.join(folder, exe)
      const key = file.toLowerCase()
      if (!tried.has(key) && (await check(file).catch(() => false))) {
        return file
      }
      tried.add(key)
    }
  }
  throw Error('无法确认本机 DeepSeek Harness 安装或配置')
}

export async function windowsDsh(getNetwork?: NetworkProvider) {
  const dir = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  if (!local(dir) || dir === path.parse(dir).root) {
    throw Error('请使用本机 DeepSeek 配置目录')
  }
  const home = realpathSync.native(dir)
  if (!sameWindowsFolder(home, dir)) {
    throw Error('DeepSeek 配置目录不能是链接')
  }
  const binary = await findWindowsDsh(process.env, (file) => verified(file, home))
  const catalog = new DshCatalog(home)
  const run: Runner = async (input) => {
    if (input.home !== home || input.binary !== binary || !(await verified(binary, home))) {
      throw Error('DeepSeek Harness 安装或配置已变更')
    }
    await input.validate()
    await runDsh(input, getNetwork)
  }
  return { binary, home, catalog, run }
}
