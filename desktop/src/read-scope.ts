import { needsInput, type Exchange } from './conversation'

// 只决定是否附加已授权目录的源码节选，不授予目录访问或执行权限。
const exclude =
  /(?:不(?:用|要|需|必|准|能|允许)?|无须|无需|禁止|别|免于)[^，。！？\n]{0,15}(?:项目|工程|源码|代码|目录|仓库|工作区|文件|本地)|(?:只|仅)(?:依据|根据|用|看|处理|分析|使用|参考)?(?:我|本条|以下|下列|下方|这段|所给|提供|贴出|给出|文本|图片|截图)|\b(?:without|do not|don't|no need to|never)\b[^\n.!?]{0,55}\b(?:repo(?:sitory)?|project|source|code|files?|workspace|directory)\b/i
const textOnly =
  /翻译|译为|译成|润色|改写|校对|纠错|排版|概括|缩写|扩写|总结以下|总结这|总结下|算一下|(?:^|请|帮我)计算|(?:下面|以下|贴出|所给|这段|提供的|粘贴的)(?:的)?(?:代码|片段|日志|文本|内容|报错|样例)|\b(?:translate|rewrite|rephrase|summari[sz]e|proofread|calculate|pasted|snippet)\b/i
const project =
  /(?:项目|工程|仓库|工作区|代码)(?:中|里|内|下|的)|源码|代码库|调用链|调用方|实现逻辑|处理逻辑|实现代码|业务逻辑|(?:查|看|检查|阅读|分析|解释|核对|结合|根据|定位|走读|审查|参考|对照|排查|追踪|搜索|检索).{0,32}(?:代码|工程|仓库|项目|工作区|函数|模块|实现|方法|类文件|配置文件)|\w\.(?:tsx?|jsx?|java|kt|swift|go|py|rs|cpp|cs|vue|rb|php|sql)\b|\b(?:repo(?:sitory)?|codebase|source code|workspace|implementation)\b|\b(?:inspect|analy[sz]e|review|check|debug|trace|in this)\b.{0,48}\b(?:project|function|module|code)\b/i

function sourceIntent(input: string) {
  const text = input.normalize('NFKC').trim()
  if (exclude.test(text) || textOnly.test(text)) {
    return false
  }
  // 粘贴内容中的文件名、注释和代码标识符不能单独触发项目读取。
  const instruction = text.split(
    /\x60{3}|(?:日志|报错|样例|文本|片段|内容|log|sample|text)\s*[:：]/i,
    1
  )[0]
  if (project.test(instruction)) {
    return true
  }
  if (instruction !== text) {
    return false
  }
}

export function sourceQuery(message: string, history: Exchange[] = []) {
  const current = sourceIntent(message)
  if (current !== undefined) {
    return current ? message : undefined
  }
  // 只在明确续问或补齐上一轮资料时沿用项目范围。跳过连续的澄清，不跨到无关话题。
  let follow = message
  for (let i = history.length - 1; i >= 0; i--) {
    const { question, reply } = history[i]
    if (
      !needsInput(reply) &&
      !/^(?:请)?(?:再|继续|刚才|之前|上面|上次|接着|接上|那|还有)|^(?:continue|follow up)\b/i.test(
        follow.trim()
      )
    ) {
      return
    }
    const prior = sourceIntent(question)
    if (prior !== undefined) {
      return prior ? message + ' ' + question : undefined
    }
    follow = question
  }
}
