// 网页和桌面端共用纯 DOM 视图。用户输入只经 textContent 和表单 value 展示。
export const states = {
  new: '待分派',
  offered: '待接单',
  working: '执行中',
  input: '待补充',
  review: '待验收',
  stopping: '等待停止',
  done: '已完成',
  failed: '已失败',
  cancelled: '已取消',
  SUBMITTED: '待接单',
  WORKING: '执行中',
  INPUT_REQUIRED: '待补充',
  COMPLETED: '已完成',
  STOPPING: '等待停止',
  CANCELED: '已停止',
  FAILED: '执行失败',
  REJECTED: '已拒绝',
}
const agentPhases = {
  starting: '正在启动',
  reading: '正在读取项目',
  analyzing: '正在分析',
  command: '正在执行命令',
  editing: '正在修改文件',
  tool: '正在调用工具',
  approval: '等待本机审批',
  replying: '正在生成答复',
  testing: '正在验证',
  draft: '草稿已生成，待本机确认',
  stopped: '处理已停止',
  failed: '执行受阻',
  waiting: '等待补充信息',
  replied: '已生成答复',
}
function duration(seconds) {
  const minutes = Math.floor(seconds / 60)
  return (minutes ? minutes + ' 分 ' : '') + (seconds % 60) + ' 秒'
}
export function activityLabel(status, now = Date.now()) {
  const phase = agentPhases[status.phase]
  const age = Math.max(0, Math.floor((now - status.updated) / 1000))
  if (['draft', 'stopped', 'failed', 'waiting', 'replied'].includes(status.phase)) {
    return phase + ' · 用时 ' + duration(status.elapsed)
  }
  if (age >= 45) {
    return '进度暂未更新 · ' + duration(age) + '前最后上报 · ' + phase
  }
  const action = status.idle + age
  const detail =
    action >= 60
      ? '执行端在线，' + duration(action) + '无新动作'
      : age < 5
        ? '刚刚上报'
        : age + ' 秒前上报'
  return phase + ' · 已用 ' + duration(status.elapsed + age) + ' · ' + detail
}

const labels = {
  create: '发起问题',
  assign: '分派',
  claim: '接单',
  decline: '拒绝',
  progress: '更新进度',
  ask: '请求补充',
  answer: '补充信息',
  finish: '提交结果',
  fail: '报告失败',
  say: '参与讨论',
  approve: '验收结论',
  cancel: '申请取消',
  stop: '确认停止',
  reopen: '继续追问',
  archive: '归档',
  restore: '恢复归档',
}
const closed = ['done', 'cancelled', 'failed']
const date = (ms) =>
  new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
const key = () => crypto.randomUUID().replaceAll('-', '')
function node(tag, cls = '', value = '') {
  const n = document.createElement(tag)
  n.className = cls
  n.textContent = value
  return n
}
function row(...children) {
  const n = node('div', 'wk-row')
  n.append(...children)
  return n
}
function select(name, choices, current, action) {
  const n = node('select')
  n.setAttribute('aria-label', name)
  for (const [value, label] of choices) {
    n.add(new Option(label, value, false, value === current))
  }
  n.onchange = () => action(n.value)
  return n
}
function badge(state, runs) {
  const label = node('span', 'wk-state wk-' + state, states[state])
  if (state === 'offered' || state === 'SUBMITTED') {
    label.dataset.waiting = runs.map((run) => run.id).join(',')
    if (runs.some((run) => run.activity)) {
      label.textContent = '待人工接单'
    }
  }
  return label
}
export function mountWork(root, request, options = {}) {
  root.classList.add('wk')
  const drafts = options.drafts || new Map()
  const running = options.running || new Set()
  let board,
    focus = '',
    version = 0,
    busy = false,
    destroyed = false,
    edit = '',
    agent = '',
    tab = 'qa'
  let items = [],
    events = [],
    query = '',
    filter = 'open',
    loading = false,
    last = '',
    analyzing = ''
  let relabel = () => {}
  const view = node('div'),
    status = node('div', 'wk-alert')
  status.setAttribute('role', 'status')
  root.replaceChildren(status, view)
  const name = (d) => board?.members.find((m) => m.device === d)?.name || d
  // 仅刷新当前执行的状态行，保留焦点、表单草稿和展开的详情。
  const statuses = new WeakMap()
  function paintActivity(el) {
    const value = statuses.get(el)
    el.hidden = !value
    const inactive =
      value && ['draft', 'stopped', 'failed', 'waiting', 'replied'].includes(value.phase)
    el.classList.toggle('wk-stale', !!value && !inactive && Date.now() - value.updated >= 45000)
    el.textContent = value ? el.dataset.agent + ' · ' + activityLabel(value) : ''
  }
  function activityRow(run) {
    const el = node('div', 'wk-activity')
    el.dataset.run = run.id
    el.dataset.agent = name(run.device) + ' 的 Agent'
    statuses.set(el, run.activity)
    paintActivity(el)
    return el
  }
  function refreshActivity(runs) {
    const updates = new Map(runs.map((r) => [r.id, r.activity]))
    for (const label of view.querySelectorAll('[data-waiting]')) {
      const ids = label.dataset.waiting.split(',')
      if (ids.some((id) => updates.has(id))) {
        label.textContent = ids.some((id) => updates.get(id)) ? '待人工接单' : '待接单'
      }
    }
    for (const el of view.querySelectorAll('.wk-activity')) {
      if (updates.has(el.dataset.run)) {
        statuses.set(el, updates.get(el.dataset.run))
      }
      paintActivity(el)
    }
  }
  function notice(message = '') {
    status.textContent = message
  }
  function act(fn) {
    return async () => {
      if (busy || destroyed) {
        return
      }
      busy = true
      notice()
      try {
        await fn()
      } catch (e) {
        notice(e.message)
      } finally {
        busy = false
      }
    }
  }
  function button(label, fn, cls = '') {
    const b = node('button', cls, label)
    b.type = 'button'
    b.onclick = act(fn)
    return b
  }
  function show(id = '') {
    if (analyzing && analyzing !== id) {
      void options.stop(analyzing).catch(() => {})
    }
    relabel = () => {}
    focus = id
    events = []
    edit = agent = ''
    tab = 'qa'
    last = ''
    version++
    return refresh(true)
  }
  async function commit(data, clear = false) {
    const result = await request({ ...data, key: key() })
    if (destroyed) {
      return
    }
    if (clear) {
      drafts.delete(focus)
    }
    edit = ''
    if (result.queued) {
      if (clear && view.querySelector('textarea')) {
        view.querySelector('textarea').value = ''
      }
      notice('网络中断，已在本机加密暂存，连接恢复后补传。')
      last = ''
      return
    }
    await show(result.id || focus)
  }
  function input(id, placeholder) {
    const field = node('textarea')
    field.placeholder = placeholder
    field.setAttribute('aria-label', placeholder)
    field.rows = 3
    field.maxLength = 2400
    field.value = drafts.get(id) || ''
    field.oninput = () => drafts.set(id, field.value)
    return field
  }
  function renderList(more, searchDraft = query) {
    const box = node('div', 'wk-list')
    const field = node('input')
    field.type = 'search'
    field.placeholder = '搜索任务、问答、结论或编号'
    field.setAttribute('aria-label', field.placeholder)
    field.maxLength = 80
    field.value = searchDraft
    relabel = () => renderList(more, field.value)
    const search = act(searchSimple)
    field.onkeydown = (e) => {
      if (e.key === 'Enter') {
        void search()
      }
    }
    const filters = row(field, button('搜索', searchSimple))
    async function searchSimple() {
      query = field.value.trim()
      await refresh(true)
    }
    if (board.write) {
      filters.append(
        button(
          '新建任务',
          () => {
            edit = edit ? '' : 'create'
            renderList(more)
          },
          'wk-primary'
        )
      )
    }
    box.append(filters)
    const tools = row()
    for (const [k, label] of Object.entries({
      open: '进行中',
      mine: '与我相关',
      watch: '关注',
      done: '已结束',
      archive: '归档',
      all: '全部',
    })) {
      tools.append(
        button(
          label,
          async () => {
            filter = k
            await refresh(true)
          },
          filter === k ? 'wk-active' : 'wk-link'
        )
      )
    }
    if (board.me === board.owner && board.write) {
      const mode = select(
        '新群消息建单方式',
        [
          ['auto', '排查自动建单'],
          ['suggest', '仅建议建单'],
          ['manual', '手动建单'],
        ],
        board.mode,
        (v) =>
          act(async () => {
            await request({ op: 'policy', mode: v })
            await refresh(true)
          })()
      )
      mode.className = 'wk-right'
      tools.append(mode)
    }
    box.append(tools)
    if (edit === 'create') {
      const field = input('', '描述需要协作的问题，群成员可见')
      box.append(
        field,
        row(
          button('取消', () => {
            edit = ''
            renderList(more)
          }),
          button(
            '公开建单',
            () =>
              commit({ op: 'create', source: null, auto: false, text: field.value.trim() }, true),
            'wk-primary'
          )
        )
      )
    }
    const list = node('div', 'wk-sheet')
    if (!items.length) {
      list.append(
        node(
          'div',
          'wk-empty',
          query ? '没有匹配的任务' : '这里还没有任务。新问题和处理进度会集中显示在这里。'
        )
      )
    }
    for (const item of items) {
      const b = button('', () => show(item.id), 'wk-item')
      const who = item.runs.map((r) => name(r.device)).join('、')
      const meta = row(node('span', 'wk-number', '#' + item.number), badge(item.state, item.runs))
      if (item.unread) {
        meta.append(node('span', 'wk-unread', item.unread + ' 条未读'))
      }
      meta.append(node('span', 'wk-right', date(item.updated)))
      b.append(
        meta,
        node('strong', '', item.title),
        node(
          'div',
          'wk-muted',
          name(item.author) +
            ' 发起  ·  第 ' +
            item.round +
            ' 轮' +
            (who
              ? '  ·  ' +
                who +
                '  ' +
                item.runs.filter((r) => r.state === 'COMPLETED').length +
                '/' +
                item.runs.length +
                ' 完成'
              : '') +
            (item.following ? '  ·  已关注' : '')
        )
      )
      b.append(...item.runs.map(activityRow))
      list.append(b)
    }
    box.append(list)
    if (more) {
      box.append(button('加载更多任务', () => refresh(true, 'list')))
    }
    view.replaceChildren(box)
  }
  function renderDetail(w, more, assignment) {
    relabel = () => renderDetail(w, more)
    const manager = board.write && (board.me === board.owner || board.me === w.author)
    const done = closed.includes(w.state)
    const base = { id: w.id, round: w.round }
    const control = (op, extra = {}) => commit({ ...base, op, rev: w.rev, ...extra })
    const box = node('div', 'wk-detail')
    const head = row(
      button('‹ 任务看板', () => show(), 'wk-link'),
      node('span', 'wk-number', '#' + w.number),
      badge(w.state, w.runs),
      button(
        w.following ? '取消关注' : '关注任务',
        async () => {
          await request({ op: 'follow', id: w.id, following: !w.following })
          await refresh(true)
        },
        'wk-right'
      )
    )
    box.append(
      head,
      node('h2', '', w.title),
      node(
        'div',
        'wk-muted',
        name(w.author) + ' 发起  ·  第 ' + w.round + ' 轮  ·  更新于 ' + date(w.updated)
      )
    )
    const team = node('div', 'wk-team')
    if (manager && w.state === 'new' && !w.archived) {
      const choices = board.members
        .filter((m) => m.enabled)
        .map((m) => [m.device, name(m.device) + (m.online ? ' · 在线' : ' · 离线')])
      const lead = select(
        '负责人',
        [['', '选择负责人'], ...choices],
        assignment?.lead || '',
        () => {}
      )
      const extra = node('div', 'wk-row')
      const checks = []
      for (const [d, title] of choices) {
        const label = node('label')
        const c = node('input')
        c.type = 'checkbox'
        c.value = d
        c.checked = assignment?.extra.includes(d) || false
        label.append(c, title)
        extra.append(label)
        checks.push(c)
      }
      const details = node('details')
      details.append(node('summary', '', '添加协作 Agent'), extra)
      details.open = !!assignment?.open
      relabel = () =>
        renderDetail(w, more, {
          lead: lead.value,
          extra: checks.filter((c) => c.checked).map((c) => c.value),
          open: details.open,
        })
      team.append(
        row(
          lead,
          button(
            '确认分派',
            () => {
              if (!lead.value) {
                throw Error('请先选择负责人')
              }
              return control('assign', {
                agents: [
                  lead.value,
                  ...checks.filter((c) => c.checked && c.value !== lead.value).map((c) => c.value),
                ],
              })
            },
            'wk-primary'
          )
        ),
        details
      )
    }
    for (const r of w.runs) {
      const member = board.members.find((m) => m.device === r.device)
      const info = row(
        node('b', '', name(r.device)),
        node(
          'span',
          'wk-muted',
          (r.lead ? '负责人' : '协作') +
            (member?.online ? '' : member?.enabled ? ' · 设备离线' : ' · 暂不可用')
        ),
        badge(r.state, [r])
      )
      team.append(info)
    }
    const ops = row()
    if (manager && !w.archived && !done && w.state !== 'stopping') {
      ops.append(
        button(
          '取消任务',
          () => {
            if (confirm('确认取消本任务？执行中的成员需要确认停止。')) {
              return control('cancel')
            }
          },
          'wk-link'
        )
      )
    }
    if (manager && done) {
      ops.append(
        button(w.archived ? '恢复归档' : '归档任务', () =>
          control(w.archived ? 'restore' : 'archive')
        )
      )
    }
    if (team.childElementCount) {
      box.append(team)
    }
    box.append(...w.runs.map(activityRow), ops)
    const tabs = row()
    function redraw() {
      renderDetail(w, more)
    }
    for (const [k, label] of Object.entries({
      qa: '问答',
      progress: '执行进度',
      conclusion: '结论',
      log: '操作记录',
    })) {
      tabs.append(
        button(
          label,
          () => {
            tab = k
            redraw()
          },
          tab === k ? 'wk-active' : 'wk-link'
        )
      )
    }
    tabs.append(
      select(
        '按成员筛选',
        [['', '全部成员'], ...board.members.map((m) => [m.device, m.name])],
        agent,
        (v) => {
          agent = v
          redraw()
        }
      )
    )
    box.append(tabs)
    if (more) {
      box.append(button('加载更早记录', () => refresh(true, 'detail')))
    }
    const body = node('div', 'wk-thread')
    for (const e of events) {
      const kinds = {
        qa: ['create', 'reopen', 'ask', 'answer', 'say', 'finish', 'fail', 'approve', 'decline'],
        conclusion: ['approve', 'finish'],
        progress: [
          'assign',
          'claim',
          'decline',
          'ask',
          'answer',
          'progress',
          'stop',
          'cancel',
          'finish',
          'fail',
        ],
      }
      if (tab !== 'log' && !kinds[tab].includes(e.kind)) {
        continue
      }
      if (
        agent &&
        agent !== e.actor &&
        !['create', 'reopen', 'answer', 'approve'].includes(e.kind)
      ) {
        continue
      }
      const card = node('div', 'wk-event wk-' + e.kind)
      card.append(
        row(
          node('b', '', name(e.actor)),
          node('span', 'wk-muted', labels[e.kind] + ' · 第 ' + e.round + ' 轮'),
          node('span', 'wk-right', date(e.at))
        )
      )
      if (e.body) {
        card.append(node('div', 'wk-message', e.body))
      }
      body.append(card)
    }
    if (!body.childElementCount) {
      body.append(
        node('div', 'wk-empty', tab === 'conclusion' ? '尚未提交结论' : '此筛选下暂无记录')
      )
    }
    box.append(body)
    const mine = w.runs.find((r) => r.device === board.me)
    if (board.write && !w.archived) {
      const choices = []
      if (!done && w.state !== 'stopping') {
        choices.push(['say', '参与讨论'])
      }
      if (mine?.state === 'SUBMITTED') {
        ops.prepend(
          button(
            '接单',
            () => commit({ ...base, op: 'claim', run: mine.id, version: mine.version }),
            'wk-primary'
          )
        )
        choices.push(['decline', '拒绝接单'])
      }
      if (mine?.state === 'STOPPING') {
        ops.append(
          button('确认已停止', () => {
            if (analyzing === w.id) {
              throw Error('请先停止本机分析')
            }
            if (confirm('确认本机已停止执行此任务？')) {
              return commit({ ...base, op: 'stop', run: mine.id, version: mine.version })
            }
          })
        )
      }
      if (mine?.state === 'WORKING') {
        choices.push(
          ['ask', '请求补充'],
          ['progress', '更新进度'],
          ['finish', '提交结果'],
          ['fail', '报告失败']
        )
      }
      if (manager) {
        for (const r of w.runs.filter((r) => r.state === 'INPUT_REQUIRED')) {
          choices.unshift(['answer/' + r.id, '回复 ' + name(r.device)])
        }
        if (w.state === 'review') {
          choices.unshift(['approve', '验收结论'])
        }
        if (done || w.state === 'review') {
          choices.push(['reopen', '继续追问'])
        }
      }
      if (choices.length) {
        const editor = node('div', 'wk-editor')
        const field = input(w.id, '本任务内公开，勿填写私信、密钥或原始日志')
        const mode = select('消息类型', choices, edit, (v) => {
          edit = v
        })
        const send = button(
          '发送',
          async () => {
            const [op, id] = mode.value.split('/')
            const text = field.value.trim()
            if (!text) {
              throw Error('请填写要公开的内容')
            }
            const data = { ...base, op, text }
            if (['approve', 'reopen'].includes(op)) {
              data.rev = w.rev
            } else if (op !== 'say') {
              const r = id ? w.runs.find((r) => r.id === id) : mine
              data.run = r.id
              data.version = r.version
            }
            await commit(data, true)
          },
          'wk-primary'
        )
        const buttons = row(mode, send)
        if (mine?.state === 'WORKING' && options.analyze) {
          const draft = node('button', 'wk-right', running.has(w.id) ? '停止分析' : '本机只读分析')
          draft.type = 'button'
          draft.onclick = async () => {
            if (running.has(w.id)) {
              await options.stop(w.id)
              return
            }
            if (analyzing || running.size) {
              notice('已有本机分析正在运行')
              return
            }
            if (field.value && !confirm('用分析结果替换当前草稿？')) {
              return
            }
            const previous = field.value
            analyzing = w.id
            running.add(w.id)
            draft.textContent = '停止分析'
            try {
              const result = await options.analyze(w.id, mine.id)
              if ((drafts.get(w.id) || '') !== previous) {
                if (!destroyed) {
                  notice('草稿已另行编辑，已保留当前内容。')
                }
                return
              }
              drafts.set(w.id, result.summary.slice(0, 2400))
              if (destroyed) {
                return
              }
              if (focus === w.id) {
                edit =
                  result.outcome === 'clarify'
                    ? 'ask'
                    : result.outcome === 'completed'
                      ? 'finish'
                      : 'fail'
                notice('分析草稿仅本机可见，请核对脱敏后发送。')
                await refresh(true)
              }
            } catch (e) {
              if (!destroyed) {
                notice(e.message)
              }
            } finally {
              analyzing = ''
              running.delete(w.id)
              if (focus === w.id && !destroyed) {
                await refresh(true)
              }
            }
          }
          buttons.append(draft)
        }
        editor.append(field, buttons)
        box.append(editor)
      }
    }
    view.replaceChildren(box)
  }

  async function refresh(force = false, more = '') {
    if (
      destroyed ||
      (!force && (loading || busy || root.hidden || root.closest('[hidden]') || document.hidden))
    ) {
      return
    }
    const v = ++version,
      id = focus
    loading = true
    try {
      if (!board || !id) {
        const next = await request({
          op: 'list',
          q: query,
          filter,
          before: more === 'list' ? items.at(-1).rev : 0,
        })
        if (v !== version || destroyed) {
          return
        }
        board = next
        items = more === 'list' ? [...items, ...next.items] : next.items
      }
      if (id) {
        const next = await request({
          op: 'detail',
          id,
          before: more === 'detail' ? events[0].seq : 0,
        })
        if (v !== version || destroyed) {
          return
        }
        const w = next.item
        refreshActivity(w.runs)
        const fingerprint = JSON.stringify([w.rev, w.following, more])
        if (!force && last === fingerprint && !w.unread) {
          return
        }
        if (!force && view.querySelector('textarea:focus,input:focus,select:focus,details[open]')) {
          if (last !== fingerprint) {
            notice('当前任务有更新，移开输入焦点后可查看。草稿已保留。')
          }
          return
        }
        last = fingerprint
        events = more === 'detail' ? [...next.events, ...events] : next.events
        renderDetail(w, next.more)
        if (w.unread && !document.hidden) {
          await request({ op: 'read', id, seen: w.rev })
        }
      } else {
        refreshActivity(items.flatMap((item) => item.runs))
        const fingerprint = JSON.stringify([items, board.mode, board.members], (k, v) =>
          k === 'activity' ? undefined : v
        )
        if (
          !force &&
          (last === fingerprint ||
            edit ||
            view.querySelector('input:focus,select:focus') ||
            items.length > 40)
        ) {
          return
        }
        last = fingerprint
        renderList(board.more)
      }
    } catch (e) {
      if (v === version && !destroyed) {
        if (/无效|不可见|授权失效|重新登录/.test(e.message)) {
          relabel = () => {}
          view.replaceChildren()
          drafts.clear()
        }
        notice(e.message)
      }
    } finally {
      if (v === version) {
        loading = false
      }
    }
  }
  const timer = setInterval(() => void refresh(), options.interval || 12000)
  const clock = setInterval(() => refreshActivity([]), 5000)
  return {
    show,
    refresh,
    relabel() {
      if (!destroyed) {
        // 心跳不改变任务版本。换语言重画表单时沿用原进度行收到的最新状态。
        const activity = [...view.querySelectorAll('.wk-activity')].map((el) => ({
          id: el.dataset.run,
          activity: statuses.get(el),
        }))
        relabel()
        refreshActivity(activity)
      }
    },
    destroy() {
      if (analyzing && !options.keepAnalysisOnDestroy) {
        void options.stop(analyzing).catch(() => {})
      }
      destroyed = true
      clearInterval(timer)
      clearInterval(clock)
      if (!options.drafts) {
        drafts.clear()
      }
      root.replaceChildren()
    },
  }
}
