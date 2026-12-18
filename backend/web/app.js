import { mountWork, states } from './work.js'
let workView, stream
const el = (id) => document.getElementById(id)
const labels = {
  sent: '已发送',
  received: '已收到',
  accepted: '已接单',
  delivered: '已送达',
  replied: '已回复',
  returning: '等待回执',
  confirmed: '回传已确认',
}
const date = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false })
const make = (tag, text, cls = '') => {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = cls
  return node
}
let timer,
  last = 0,
  revision = 0
function notice(text) {
  clearTimeout(timer)
  el('notice').textContent = text
  el('notice').hidden = false
  timer = setTimeout(() => {
    el('notice').hidden = true
  }, 3400)
}
function guard(fn) {
  return async (e) => {
    e?.preventDefault()
    try {
      await fn()
    } catch (err) {
      notice(err.message)
    }
  }
}
function button(text, fn, cls = '') {
  const node = make('button', text, cls)
  node.onclick = guard(fn)
  return node
}
function signedOut(message) {
  revision++
  workView?.destroy()
  workView = undefined
  stream?.close()
  tab(false)
  el('invite').close()
  el('link').value = ''
  el('hint').textContent = message
  el('login').hidden = false
  el('room').hidden = el('logout').hidden = true
  el('people').replaceChildren()
  el('rows').replaceChildren()
  el('account').textContent = ''
}
async function api(action, body = {}) {
  const response = await fetch('./api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  })
  const data = await response.json().catch(() => ({ error: '服务暂时不可用，请稍后重试' }))
  if (response.status === 401) {
    signedOut(data.error)
  }
  if (!response.ok) {
    throw Error(data.error)
  }
  return data
}
function person(member, owner, admin) {
  const { name, device, grants } = member
  const row = make('article', '')
  const head = make('div', '', 'line')
  head.append(make('b', '@' + name), make('code', device))
  if (owner) {
    head.append(make('small', '群主'))
  }
  const status = member.reachable ? '已连通' : member.online ? '在线 · 暂未连通' : '离线'
  head.append(make('span', status, 'push ' + (member.online ? 'online' : 'offline')))
  row.append(head)
  if (admin && !owner) {
    const tools = make('div', '', 'line tools')
    const note = make('input', '')
    note.placeholder = '仅群主可见的备注'
    note.maxLength = 60
    note.value = member.note
    tools.append(
      note,
      button('保存备注', async () => {
        await api('note', { device, note: note.value })
        notice('备注已保存')
      })
    )
    tools.append(
      button(
        '生成访问链接',
        async () => {
          const { ticket } = await api('invite', { device })
          el('recipient').textContent = '邀请 @' + name + ' 查看群记录'
          el('link').value = location.origin + location.pathname + '#' + ticket
          el('copy').textContent = '复制链接'
          el('invite').showModal()
          await load()
        },
        'push'
      )
    )
    const blocked = member.taskBlocked
    tools.append(
      button(blocked ? '恢复任务权限' : '停用任务权限', async () => {
        if (!blocked && !confirm('停用 @' + name + ' 的群任务权限？群聊和网页访问不受影响。')) {
          return
        }
        await api('registration', { op: blocked ? 'restore' : 'disable', device })
        await load()
        notice(blocked ? '任务权限已恢复' : '任务权限已停用')
      })
    )
    if (grants.includes('ticket') || grants.includes('session')) {
      tools.append(
        button('撤销网页访问', async () => {
          if (confirm('将使 @' + name + ' 的网页登录和未用链接失效。继续吗？')) {
            await api('revoke', { device })
            await load()
            notice('网页访问已撤销')
          }
        })
      )
    }
    const description = grants.includes('session')
      ? '网页已授权'
      : grants.includes('ticket')
        ? '链接待使用'
        : '未授权网页访问'
    row.append(
      make(
        'small',
        description + (member.lastSeen ? ' · 最近在线 ' + date(member.lastSeen * 1000) : '')
      ),
      tools
    )
  }
  return row
}
function message(item, names, admin) {
  const node = make('article', '')
  const head = make('div', '', 'line')
  const name = '@' + names[item.sender] + (item.recipient ? ' → @' + names[item.recipient] : '')
  head.append(
    make('b', name),
    make('small', item.recipient ? '私信 · ' + labels[item.state] : '群消息'),
    make('time', date(item.at))
  )
  if (admin) {
    head.append(
      button(
        item.archived ? '恢复' : '归档',
        async () => {
          await api('archive', { seq: item.seq, archived: !item.archived })
          await load()
          notice(item.archived ? '已恢复' : '记录已归档，成员不可见')
        },
        'push'
      )
    )
  }
  node.append(head)
  if (item.body) {
    node.append(make('div', item.body, 'body'))
    if (admin && !item.archived) {
      node.append(
        button(
          item.work
            ? '#' + item.work.number + ' · ' + states[item.work.state] + ' · 查看任务'
            : '转为任务',
          async () => {
            const w =
              item.work ||
              (await api('work', {
                op: 'promote',
                seq: item.seq,
                key: crypto.randomUUID().replaceAll('-', ''),
              }))
            tab(false, true, w.id)
          }
        )
      )
    }
  }
  return node
}
let query = { keyword: '', filter: 'all' }
async function load(more = false) {
  const request = ++revision
  const data = await api('query', { ...query, before: more ? last : 0 })
  if (request !== revision) {
    return
  }
  const names = Object.fromEntries(data.members.map((m) => [m.device, m.name]))
  const admin = data.owner === data.me
  el('login').hidden = true
  el('room').hidden = el('logout').hidden = false
  el('account').textContent = '@' + names[data.me]
  el('filter').hidden = !admin
  el('project').textContent = data.project + ' 协作群'
  el('sync').textContent =
    (data.fresh
      ? data.members.filter((m) => m.online).length + ' 人在线'
      : '同步已暂停，在线状态已过期') +
    ' · 最近同步 ' +
    date(data.synced * 1000)
  el('privacy').textContent =
    '保留群主设备同步的近 30 天记录，最多 10,000 条。' +
    (admin ? '私信只显示收发状态。归档后成员不可见。' : '只显示未归档的群消息。')
  el('members').textContent = '群成员 · ' + data.members.length
  el('scope').textContent = admin
    ? '访问链接仅用于查看网页。撤销网页访问不会移出协作群，也不影响本机 Codex 授权。'
    : '在线状态由群主设备同步。'
  el('people').replaceChildren(
    ...data.members.map((m) => person(m, m.device === data.owner, admin))
  )
  if (!more) {
    el('rows').replaceChildren()
  }
  el('rows').append(...data.messages.map((m) => message(m, names, admin)))
  if (!el('rows').childElementCount) {
    el('rows').append(make('div', '暂无符合条件的记录', 'empty'))
  }
  last = data.messages.at(-1)?.seq ?? 0
  el('more').hidden = !data.more
}
function tab(members, tasks = false, id = '') {
  stream?.close()
  el('tasks').setAttribute('aria-pressed', String(tasks))
  el('work').hidden = !tasks
  if (tasks) {
    workView ??= mountWork(el('work'), (data) => api('work', data))
    void workView.show(id)
    stream = new EventSource('./events')
    stream.onmessage = () => workView?.refresh()
    // 浏览器自动恢复 SSE，若达到服务端订阅上限则由面板轮询。
  }
  el('messages').setAttribute('aria-pressed', String(!members && !tasks))
  el('members').setAttribute('aria-pressed', String(members))
  el('roster').hidden = !members
  el('history').hidden = members || tasks
}
function search() {
  query = { keyword: el('keyword').value.trim(), filter: el('filter').value }
  return load()
}
el('tasks').onclick = () => tab(false, true)
el('members').onclick = () => tab(true)
el('messages').onclick = guard(async () => {
  tab(false)
  await load()
})
el('refresh').onclick = el('retry').onclick = guard(async () => {
  await load()
  if (!el('work').hidden) {
    await workView?.refresh(true)
  }
})
el('search').onsubmit = el('filter').onchange = guard(search)
el('more').onclick = guard(() => load(true))
el('copy').onclick = guard(async () => {
  el('link').select()
  await navigator.clipboard.writeText(el('link').value)
  el('copy').textContent = '已复制'
})
el('close').onclick = () => el('invite').close()
el('invite').onclose = () => {
  el('link').value = ''
}
el('logout').onclick = guard(async () => {
  await api('logout')
  signedOut('已退出登录。')
})
guard(async () => {
  const ticket = location.hash.slice(1)
  if (ticket) {
    history.replaceState(null, '', location.pathname)
    await api('login', { ticket })
  }
  await load()
})()
