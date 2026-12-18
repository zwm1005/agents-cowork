const $ = (id) => document.getElementById(id)
const selected = new Set()
let state,
  timer,
  pairing = false
const show = (id, visible) => {
  $(id).hidden = !visible
}
const update = () => {
  $('count').textContent = '已选 ' + selected.size + ' / ' + state.projects.length
  $('create').disabled = !selected.size
}
function renderList() {
  const q = $('query').value.trim().toLowerCase()
  $('list').replaceChildren()
  for (const { id, name, path } of state.projects) {
    if (
      !(name + ' ' + path).toLowerCase().includes(q) ||
      ((pairing || state.active) && !selected.has(id))
    ) {
      continue
    }
    const row = document.createElement('label'),
      check = document.createElement('input')
    check.type = 'checkbox'
    check.disabled = pairing || !!state.active || state.saved
    check.checked = selected.has(id)
    check.onchange = () => {
      if (check.checked) {
        selected.add(id)
      } else {
        selected.delete(id)
      }
      update()
    }
    const descriptions = document.createElement('span'),
      title = document.createElement('b'),
      detail = document.createElement('small')
    title.textContent = name
    detail.textContent = path
    detail.title = path
    descriptions.append(title, detail)
    row.append(check, descriptions)
    $('list').append(row)
  }
  update()
}
function render() {
  const editable = !pairing && !state.active && !state.saved
  $('account').textContent = state.account
  $('status').textContent = pairing
    ? '在 iPhone 上扫码或粘贴链接，然后在 Mac 上核对短码。'
    : state.active
      ? '已配对 · ' + state.host + ' · 仅开放以下工作区。停止连接后手机无法继续读取。'
      : state.saved
        ? '连接已停止。可恢复已授权的工作区，或解除配对后重新选择。'
        : '只勾选允许手机查看的项目。会话正文可能含敏感内容。默认不开放任何项目。'
  $('warning').textContent = [
    state.partial ? '桌面旧归属不可用，部分历史可能缺失。' : '',
    state.unavailable.length
      ? '目录不可用，已排除 ' +
        state.unavailable.length +
        ' 个项目（' +
        state.unavailable.join('、') +
        '）。'
      : '',
  ].join('')
  show('network', editable)
  show('search', !pairing)
  show('pair', pairing)
  show('refresh', !pairing)
  show('stop', pairing || !!state.active)
  show('forget', state.saved || !!state.active)
  show('resume', state.saved && !state.active)
  show('create', editable)
  show('rememberRow', editable)
  renderList()
}
async function run(action, extra = {}) {
  $('error').textContent = ''
  try {
    const result = await window.phone.action({ action, ...extra })
    if (result.error) {
      $('error').textContent = result.error
      return
    }
    if (result.reload) {
      await run('list')
      return
    }
    if (action === 'list') {
      state = result
      selected.clear()
      for (const id of state.active ?? []) {
        selected.add(id)
      }
      pairing = false
      clearInterval(timer)
      $('qr').removeAttribute('src')
      $('host').replaceChildren(
        ...state.hosts.map((a) => new Option(a.name + ' · ' + a.host, a.host))
      )
      $('query').value = ''
      render()
    } else if (result.qr) {
      pairing = true
      $('qr').src = result.qr
      $('copy').textContent = '复制配对链接'
      const tick = () => {
        $('timer').textContent =
          '剩余 ' + Math.max(0, Math.ceil((result.expires - Date.now()) / 1000)) + ' 秒'
      }
      tick()
      timer = setInterval(tick, 1000)
      render()
    } else if (result.copied) {
      $('copy').textContent = '已复制'
    }
  } catch {
    $('error').textContent = '请重新读取工作区。'
  }
}
$('query').oninput = renderList
$('refresh').onclick = () => run('list')
$('create').onclick = () =>
  run('pair', { host: $('host').value, projects: [...selected], remember: $('remember').checked })
for (const action of ['copy', 'stop', 'forget', 'resume']) {
  $(action).onclick = () => run(action)
}
window.phone.onChange(() => run('list'))
void run('list')
