// 错误仅映射为固定的本机提示。不要把模型返回、进程日志或配置内容发给对方。
const messages = {
  index: '当前项目没有可用的 CodeGraph 索引，请检查所选目录及索引格式。',
  arguments: '只读查询参数不符合工具要求，请核对字段和类型。',
  declined: '本机用户未同意此次调用或发送。',
  blocked: '答复未通过公开内容检查，请调整问题后重试。',
  tool: '只读查询失败，请检查工具服务及查询条件。',
  grant: '只读工具授权已失效或配置已变化，请核对本群工具。',
  empty: '查询结果没有可分享的内容，请调整查询范围。',
  oversized: '查询结果过大，请缩小查询范围。',
  network: 'Codex 网络连接失败，请检查本机网络和系统代理。',
  timeout: 'Codex 响应超时，请检查本机网络和系统代理。',
  login: 'Codex 登录已失效，请在桌面端重新登录。',
  quota: 'Codex 达到使用限制，请检查额度或稍后重试。',
  model: '当前 Codex 模型不可用，请检查模型设置。',
  config: '无法读取或隔离 Codex 配置，请检查本机配置。',
  install: '未找到可用的 Codex 程序，请检查安装位置。',
  startup: 'Codex 后台进程启动或运行失败，请检查桌面端版本。',
  workspace: 'Codex 未能在已授权目录启动正式会话，请检查项目设置。',
  permissions: 'Codex 未应用桌面端所选的权限配置，已停止任务。请检查 Codex 版本和权限设置。',
  isolation: '无法确认只读隔离，已停止自动处理。',
  format: 'Codex 返回内容未通过检查，请人工核对。',
  failed: 'Codex 未完成分析，请检查桌面端的登录和模型状态。',
}
export class AnalysisError extends Error {
  constructor(readonly reason: keyof typeof messages) {
    super(messages[reason])
  }
}
// 运行记录只接受白名单中的原因，禁止把异常正文、账号和地址带入记录或界面。
export function runErrorCode(error: unknown) {
  if (error instanceof AnalysisError && Object.hasOwn(messages, error.reason)) {
    return 'CODEX_' + error.reason.toUpperCase()
  }
}
export function runErrorHint(code?: string) {
  if (code?.startsWith('CODEX_')) {
    const name = code.slice(6).toLowerCase()
    if (Object.hasOwn(messages, name)) {
      return messages[name as keyof typeof messages]
    }
  }
}
export function responseError(error: unknown) {
  const reason = JSON.stringify(error ?? '')
  if (/unauthorized|invalid_api_key|authentication|not logged in|\b401\b/i.test(reason)) {
    return new AnalysisError('login')
  }
  if (/usageLimitExceeded|rate.limit|quota|\b429\b/i.test(reason)) {
    return new AnalysisError('quota')
  }
  if (
    /modelNotFound|model.{0,60}(not found|not supported|does not exist|unavailable)/i.test(reason)
  ) {
    return new AnalysisError('model')
  }
  if (/timeout|timed out|deadline exceeded/i.test(reason)) {
    return new AnalysisError('timeout')
  }
  if (
    /network|connection|httpConnectionFailed|streamDisconnect|sending request|websocket|proxy|dns|tls/i.test(
      reason
    )
  ) {
    return new AnalysisError('network')
  }
  return new AnalysisError('failed')
}
