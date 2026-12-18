import { fromJsonRpcErrorResponse, toJsonRpcError } from '@a2a-js/sdk/errors'
import { RpcFault } from './contract'

// SDK 会将异常 message 放上线路。只映射业务错误码，丢弃原异常所有细节。
const messages = new Map([
  [-32700, 'Invalid JSON payload'],
  [-32600, 'Request payload validation error'],
  [-32601, 'Method not found'],
  [-32602, 'Invalid parameters'],
  [-32603, 'Internal error'],
  [-32000, '任务队列已满。'],
  [-32001, '未找到任务。'],
  [-32002, '任务当前无法取消。'],
  [-32003, '不支持推送通知。'],
  [-32004, '不支持此操作。'],
  [-32005, '仅支持纯文本。'],
  [-32006, 'Agent 响应无效。'],
  [-32008, '缺少必需的扩展。'],
  [-32009, '仅支持 A2A 1.0。'],
])

export function sdkError(error: unknown) {
  const code = error instanceof RpcFault && messages.has(error.code) ? error.code : -32603
  return fromJsonRpcErrorResponse({
    jsonrpc: '2.0',
    id: null,
    error: { code, message: messages.get(code)! },
  })
}

export function failure(id: string | number | null, code: number) {
  return { jsonrpc: '2.0', id, error: toJsonRpcError(sdkError(new RpcFault(code))) }
}
