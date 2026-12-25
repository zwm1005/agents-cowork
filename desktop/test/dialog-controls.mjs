import assert from 'node:assert/strict'

export const dragRegion = (element) =>
  getComputedStyle(element).getPropertyValue('-webkit-app-region')

// Playwright 点击会自动滚动，先验证按钮在原位置能命中。
export async function checkButton(page, name) {
  const button = page.getByRole('button', { name, exact: true })
  await button.waitFor()
  assert.ok(
    await button.evaluate((btn) => {
      const { x, y, width, height } = btn.getBoundingClientRect()
      const target = document.elementFromPoint(x + width / 2, y + height / 2)
      return width >= 36 && height >= 36 && btn.contains(target)
    }),
    name + ' 应在可见区域内，且未被其他元素遮挡'
  )
  return button
}

export async function checkDialogButton(page, name) {
  const button = await checkButton(page, name)
  // 模拟鼠标事件会绕过 Electron 原生拖动区，额外核对底层与按钮样式。
  assert.equal(await page.locator('main > header').evaluate(dragRegion), 'no-drag', name)
  assert.equal(await page.locator('.chrome').evaluate(dragRegion), 'no-drag', name)
  assert.equal(await button.evaluate(dragRegion), 'no-drag', name)
}
