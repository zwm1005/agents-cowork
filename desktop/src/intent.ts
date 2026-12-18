// 仅在接收端给出即时提示。使用标注的合成短句训练字符 n-gram 近邻分类器。
// 不收集用户消息，不做在线学习。低相似度或投票分歧时把判断交给 Codex。
import type { Intent } from './protocol'
type Label = Exclude<Intent, 'unclear'>
type Vector = Map<string, number>
const examples: Record<Label, string[]> = {
  chat: [
    '你好',
    '在吗，打个招呼',
    '早上好',
    'hello',
    'ok',
    'okay',
    '谢谢啦',
    '辛苦了',
    '收到',
    '明白了',
    '好的，知道了',
    '太棒了',
    '没问题',
    '不着急',
    '晚点再说',
    '没事了',
    '我在开会',
    '下午开会',
    '明天再测',
    '大家下午好',
    '我来处理',
    '等我一下',
    '可以了',
    '已收到，谢谢',
    '问题已解决',
    '不用处理了',
    '不用查了',
    '仅供参考',
    '请忽略这条消息',
    '不用再改了',
    '这次不需要修复',
    '我已经修好了',
    '已经发你了',
    '我自己排查一下',
    '先同步下进度',
    '我把代码提交了',
    '这只是个通知',
    '今天下午准备测试退款功能',
    '明天发版，大家注意',
    '我去核对一下',
    '已经确认过了',
    '结果出来了',
    'thanks',
    'good morning',
    'all done',
    'no action needed',
    'never mind',
    'just FYI',
    'I will check the logs',
    'already fixed',
    'please do not change this',
    '我这边查完了',
    '先别动这段代码',
    '无需修改，请知悉',
    '请不要帮我处理',
    '麻烦先不要改动',
    '今天三点会议',
    '下午三点一起开会',
    '大家下午一起联调',
    '我已经排查过了',
  ],
  question: [
    '你在吗',
    '有空吗',
    '现在方便吗',
    '几点开会',
    '谁在跟进',
    '这个怎么用',
    '怎么操作',
    '这是为什么',
    '这是什么意思',
    '为什么会这样',
    '原因是什么',
    '规则是什么',
    '文档在哪',
    '地址是多少',
    '在哪个分支',
    '你知道这个接口吗',
    '这个功能支持吗',
    '现在什么情况',
    '还有多久',
    '你怎么看',
    '你觉得呢',
    '是不是这样',
    '今天能上线吗',
    '修复好了吗',
    '测试完了吗',
    '有结果了吗',
    '进度怎么样了',
    '这个正常吗',
    '你处理了吗',
    '你们什么时候发布',
    '退款到账要多久',
    '有复现步骤吗',
    '能给个建议吗',
    '可以这样做吗',
    '我该怎么排查',
    'how does this work',
    'what is this',
    'is it ready',
    'where is the config',
    'any updates',
    'when will it ship',
    'why did this happen',
    'how are you doing',
    '是哪个环境',
    '应该走哪个接口',
  ],
  task: [
    '帮我排查一下这个问题',
    '请检查这段日志',
    '帮忙看下原因',
    '麻烦查一下',
    '请修复这个错误',
    '把问题处理一下',
    '核对一下这个数字',
    '查下原因并反馈',
    '修一下这个 bug',
    '看下这个问题',
    '排查下失败原因',
    '麻烦你看看',
    '帮忙分析一下',
    '帮我修改一下',
    '请把测试结果发我',
    '帮忙验证下',
    '你来跟进一下',
    '能不能帮我排查',
    '可以帮忙查一下吗',
    '麻烦跟进下进度',
    '请帮我确认下',
    '请整理一份报告',
    '请实现这个功能',
    '更新下文档',
    '再跑一次测试',
    '请补一下测试用例',
    '帮忙复测',
    '检查下',
    '帮我确认',
    '请对比这两份文件',
    '请排查并回传结果',
    '改完后告诉我',
    '帮我跑下回归测试',
    '帮我算一下',
    '请安排处理',
    '请提交修复',
    '请处理',
    '麻烦把日志整理给我',
    '帮忙定位并回复',
    '按这个来实施下',
    'can you please check the build',
    'please investigate the failure',
    'fix the bug',
    'please review this change',
    'run the tests',
    'could you verify the result',
    'please help me reproduce this',
    'send me the report',
    'please check this issue',
    '帮我写一个测试',
    '请导出一份数据',
    '帮我看看这个异常',
    '帮我查下交易记录',
    '麻烦复测一下',
    '麻烦复测昨天的改动',
  ],
}
function features(text: string) {
  const value = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]+/gu, ' ')
    .trim()
  const chars = Array.from('^' + value + '$')
  const v = new Map<string, number>()
  for (let n = 1; n <= 4; n++) {
    for (let i = 0; i <= chars.length - n; i++) {
      const key = chars.slice(i, i + n).join('')
      if (n > 1 || /[\p{L}\p{N}]/u.test(key)) {
        v.set(key, n === 1 ? 0.48 : n === 2 ? 1 : 1.15)
      }
    }
  }
  return v
}
const samples = (Object.keys(examples) as Label[]).flatMap((label) =>
  examples[label].map((text) => ({ label, v: features(text) }))
)
const frequency = new Map<string, number>()
for (const { v } of samples) {
  for (const k of v.keys()) {
    frequency.set(k, (frequency.get(k) ?? 0) + 1)
  }
}
function normalize(v: Vector) {
  let squares = 0
  for (const [key, count] of v) {
    const df = frequency.get(key)
    if (!df) {
      v.delete(key)
      continue
    }
    const score = count * (1 + Math.log(samples.length / df))
    v.set(key, score)
    squares += score * score
  }
  for (const [key, score] of v) {
    v.set(key, score / Math.sqrt(squares))
  }
  return v
}
for (const { v } of samples) {
  normalize(v)
}
// 仅用于本机提示和模型已确认闲聊时的备用短句。所有授权私信仍交由助手判断。
export function greetingReply(text: string) {
  if (text.length > 24) {
    return ''
  }
  const value = text.trim().replace(/[。！!？?~～]+$/u, '')
  if (/^(测试|测试一下|test|ping)$/i.test(value)) {
    return '收到啦，能看到～'
  }
  if (/^(你好|哈喽|嗨|hi|hello)$/i.test(value)) {
    return '你好呀！'
  }
  if (/^(在吗|在不在)$/.test(value)) {
    return '在呀，怎么啦？'
  }
  if (/^(谢谢|多谢|谢谢啦|thanks)$/i.test(value)) {
    return '不客气～'
  }
  return ''
}

export function suggestIntent(text: string): Intent {
  if (greetingReply(text)) {
    return 'chat'
  }
  const v = normalize(features(text.slice(0, 400)))
  const neighbors = samples
    .map(({ label, v: sample }) => {
      let score = 0
      for (const [key, weight] of sample) {
        score += weight * (v.get(key) ?? 0)
      }
      return { label, score }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
  if (neighbors[0].score < 0.36) {
    return 'unclear'
  }
  let total = 0
  const votes = { chat: 0, task: 0, question: 0 }
  for (const { label, score } of neighbors) {
    const weight = score ** 3
    votes[label] += weight
    total += weight
  }
  const winner = neighbors[0].label
  // 对否定、撤销和引用的话保持保守，避免把“不用帮我查”等标成待办。
  if (
    winner === 'task' &&
    /(?:别|不必|不要|不需要|不用|无需|取消|暂缓|先不|停止|忽略|[“「"‘]|do not|don't|never mind|cancel)/iu.test(
      text
    )
  ) {
    return 'unclear'
  }
  return votes[winner] / total > 0.72 ? winner : 'unclear'
}
