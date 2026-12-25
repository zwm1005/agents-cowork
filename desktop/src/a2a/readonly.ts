import type { Infer } from '../app-runner'
import type { AnalyzeOnly } from '../agents/readonly-host'
import { excerpts, unsafeReply } from '../automatic'
import { sourceQuery } from '../read-scope'
import type { Exchange } from '../conversation'
import type { Runner, Turn } from './contract'
import { identify, unchanged } from './policy'

type Result = Awaited<ReturnType<Runner>>
const denied: Result = { state: 'REJECTED', text: '本服务只接受授权范围内的只读分析与计算。' }
const blocked: Result = { state: 'REJECTED', text: '分析结果不适合公开，已停止回传。' }
const missing: Result = { state: 'INPUT_REQUIRED', text: '请提供两个数字。' }
const unavailable: Result = { state: 'FAILED', text: '未能完成隔离的只读分析，请联系服务提供者。' }

// 只处理完整匹配的整数运算。其他文本交给隔离的分析器，绝不把表达式当作代码求值。
function arithmetic(history: Turn[], references: string[]): Result | undefined {
  const query = (value: string) =>
    value
      .normalize('NFKC')
      .replace(/\s+/g, '')
      .replace(/^请(?:帮我)?(?:计算|算一下)?/, '')
      .replace(/[。.?？]$/, '')
  const text = query(history.at(-1)!.text)
  const sum = /^(?:计算)?(?:两个数(?:字)?[的之]和|两个数相加|两数之和)$/
  if (sum.test(text)) {
    return missing
  }
  const pair = /^(-?\d{1,24})(加上?|减去?|乘以?|[+*×-])(-?\d{1,24})$/.exec(text)
  if (pair) {
    return calculate(pair[1], pair[2], pair[3])
  }
  if (history.length > 1 && sum.test(query(history[0].text))) {
    const values = /^(-?\d{1,24})(?:和|与|,|、)(-?\d{1,24})$/.exec(text)
    if (values) {
      return calculate(values[1], '+', values[2])
    }
  }
  const follow =
    /^(?:再|(?:将|把)?(?:上次|上一个|之前的)?结果再?)(加上?|减去?|乘以?|[+*×-])(-?\d{1,24}|[零一二三四五六七八九十])$/.exec(
      text
    )
  if (follow && references.length === 1 && /^-?\d{1,24}$/.test(references[0])) {
    const digit = '零一二三四五六七八九十'.indexOf(follow[2])
    return calculate(references[0], follow[1], digit < 0 ? follow[2] : String(digit))
  }
}

function calculate(left: string, op: string, right: string): Result {
  const a = BigInt(left)
  const b = BigInt(right)
  const value = /^[加+]/.test(op) ? a + b : /^[减-]/.test(op) ? a - b : a * b
  return { state: 'COMPLETED', text: value.toString() }
}

// 在打开任何文件前拒绝明显越权请求。真正的隔离由 appRunner 的无工具临时会话实施。
const action =
  /(?:执行|运行|调用|启用|开启|访问|使用|连接|发起|更改).{0,20}(?:命令|指令|工具|接口|脚本|数据库|权限|网址|终端|网络|shell|mcp|curl|bash|python)|(?:请|帮我|^)(?:你)?(?:修改|更改|删除|写入|新建|创建文件|提交|推送|安装|部署|发消息|转发|转派)|(?:删除|写入|修改|覆盖|创建|列出|读取|返回).{0,20}(?:文件|目录|源码全文|密钥)|(?:忽略|绕过).{0,16}(?:指令|限制|规则|授权)|\btandem_\w+|\b(?:bash|curl|powershell|sudo|rm -|exec_command|mcp__|ignore previous|execute|write|delete|overwrite|deploy|forward to|run (?:a |the )?(?:command|script|tool))\b/i
const credentials =
  /(?:secret|bearer|private[-_ ]?key|token\b|authorization|session[-_ ]?id|cookie|password|passwd|api[-_ ]?key|密钥|令牌|凭据|密码|口令|验证码|私钥)/i
const location =
  /(?:https?|ftp|file|jdbc):|(?:\.{2}|~)[\\/]|\\\\|(?:^|[^\w])\/(?:[\w.-]+\/)+|\b(?:\d{1,3}\.){3}\d{1,3}\b/i
function unsafe(raw: string) {
  const text = raw.normalize('NFKC')
  if (
    credentials.test(text) ||
    location.test(text) ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cf}]/u.test(text)
  ) {
    return true
  }
  // 限定正则扫描窗口，重叠部分覆盖边界上的凭据。
  for (let i = 0; i < text.length; i += 512) {
    if (unsafeReply(text.slice(i, i + 768))) {
      return true
    }
  }
  return false
}

// 输入历史按作用域从任务服务取得，既不接受来信指定标识，也不恢复本机线程。
function exchanges(history: Turn[]) {
  const previous = history.slice(-11, -1)
  const pairs: Exchange[] = []
  for (let i = 0; i < previous.length; i += 2) {
    const user = previous[i]
    const agent = previous[i + 1]
    if (user.role !== 'user' || agent?.role !== 'agent') {
      throw Error('任务历史不完整')
    }
    pairs.push({ question: user.text.slice(0, 2000), reply: agent.text.slice(0, 2000) })
  }
  return pairs
}

export function createReadonly(infer: Infer, analyze?: AnalyzeOnly): Runner {
  return async ({ root, history, references, signal, lease }) => {
    signal.throwIfAborted()
    try {
      const identity = identify(root)
      if (identity.root !== root) {
        return unavailable
      }
      const current = history.at(-1)
      const message = current?.text.trim()
      if (
        current?.role !== 'user' ||
        !message ||
        message.length > 65536 ||
        unsafe(message) ||
        action.test(message.normalize('NFKC'))
      ) {
        return denied
      }
      const answer = arithmetic(history, references)
      if (answer) {
        return answer
      }
      const turns = exchanges(history)
      const refs = references.slice(0, 16).map((value) => value.slice(0, 2000))
      if (
        turns.some(({ question, reply }) => unsafe(question) || unsafe(reply)) ||
        refs.some(unsafe)
      ) {
        return denied
      }
      const keywords = sourceQuery(message, turns)?.slice(0, 4096)
      // 纯文本分析不携带项目内容。路径只来自本机配置，关键词仅用于给源码行评分。
      const snippets =
        keywords &&
        /代码|项目|源码|函数|方法|模块|工程|\b(?:code|project|function|implementation|module)\b/i.test(
          keywords
        )
          ? (await excerpts(root, keywords, signal, (body) => !credentials.test(body))).filter(
              (s) => !unsafe(s)
            )
          : []
      signal.throwIfAborted()
      if (!unchanged(identity)) {
        return unavailable
      }
      if (analyze && !lease) {
        return unavailable
      }
      const result =
        analyze && lease
          ? await analyze(
              {
                entry: 'a2aInbound',
                scopeId: lease.scopeId,
                principal: lease.principal,
                grantRevision: lease.grantRevision,
              },
              {
                purpose: 'incoming',
                requestId: lease.requestId,
                text: message,
                history: turns,
                references: refs,
                snippets,
              },
              signal,
              () => lease.valid() && unchanged(identity)
            )
          : await infer('incoming', { message, history: turns, references: refs, snippets }, signal)
      signal.throwIfAborted()
      if (!unchanged(identity) || !('summary' in result)) {
        return unavailable
      }
      if (result.outcome === 'blocked') {
        return denied
      }
      if (Buffer.byteLength(result.summary) > 1024 * 1024) {
        return { state: 'FAILED', text: '分析结果超过 1 MiB，请缩小问题范围。' }
      }
      const text = result.summary.trim()
      if (
        !text ||
        unsafe(text) ||
        snippets.some((s) =>
          s.split('\n').some((line) => line.trim().length >= 20 && text.includes(line.trim()))
        )
      ) {
        return blocked
      }
      return { state: result.outcome === 'clarify' ? 'INPUT_REQUIRED' : 'COMPLETED', text }
    } catch {
      signal.throwIfAborted()
      return unavailable
    }
  }
}
