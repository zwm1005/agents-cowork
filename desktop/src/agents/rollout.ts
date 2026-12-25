// 仅在主进程和托管的手机服务启动时读取，不允许由网页或设置 IPC 改写。
export function agentRollout(env: NodeJS.ProcessEnv = process.env) {
  return {
    programs: env.COWORK_AGENT_PROGRAMS !== '0',
    phone: env.COWORK_AGENT_PHONE !== '0',
    writes: env.COWORK_AGENT_WRITES !== '0',
  }
}
