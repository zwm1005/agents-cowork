import { parse } from '@babel/parser'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// 仅在构建桌面视图时标注源代码中的文案。运行时不扫描或替换 DOM 里的用户文字。
export function localize(code, path, collect = () => {}) {
  const work = /[/\\]web[/\\]work\.js$/.test(path)
  const tree = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'] })
  const edits = []
  const maps = new Set([
    'states',
    'labels',
    'agentPhases',
    'tabs',
    'capabilities',
    'runLabels',
    'statuses',
    'intentNames',
    'hintNames',
    'phases',
  ])
  function visit(n, parents) {
    if (!n || !n.type) {
      return
    }
    const p = parents.at(-1)
    const value =
      n.type === 'JSXText'
        ? n.value
            .split(/\r?\n/)
            .map((line, i, lines) => {
              if (i) {
                line = line.trimStart()
              }
              if (i < lines.length - 1) {
                line = line.trimEnd()
              }
              return line
            })
            .filter(Boolean)
            .join(' ')
        : n.value
    if ((n.type === 'JSXText' || n.type === 'StringLiteral') && /[\u3400-\u9fff]/.test(value)) {
      const attribute = p.type === 'JSXAttribute' ? p.name.name : ''
      if (
        attribute &&
        !['alt', 'title', 'aria-label', 'placeholder', 'label', 'hint', 'description'].includes(
          attribute
        )
      ) {
        return
      }
      if (p.type === 'ObjectProperty' && p.key === n) {
        return
      }
      const map = parents.at(-3)
      const getter =
        p.type === 'ObjectProperty' && map?.type === 'VariableDeclarator' && maps.has(map.id.name)
      const expr = parents.findLastIndex((a) => a.type === 'JSXExpressionContainer')
      const display =
        expr >= 0 &&
        parents
          .slice(expr + 1)
          .every(
            (a) =>
              [
                'LogicalExpression',
                'ConditionalExpression',
                'ParenthesizedExpression',
                'ObjectExpression',
                'ObjectProperty',
                'MemberExpression',
              ].includes(a.type) ||
              (a.type === 'BinaryExpression' && a.operator === '+')
          )
      const prompt =
        p.type === 'CallExpression' &&
        ['flash', 'setNote', 'warn', 'setNotice', 'confirm', 'alert'].includes(
          p.callee.name ?? p.callee.property?.name
        )
      if (!getter && !display && !attribute && !prompt && !work && n.type !== 'JSXText') {
        return
      }
      if (p.type === 'BinaryExpression' && p.operator !== '+') {
        return
      }
      collect(value)
      let out = '__acwLabel(' + JSON.stringify(value) + ')'
      if (attribute || n.type === 'JSXText') {
        out = '{' + out + '}'
      }
      if (getter) {
        out = 'get ' + code.slice(p.key.start, p.key.end) + '(){return ' + out + '}'
      }
      edits.push([getter ? p.start : n.start, n.end, out])
      return
    }
    for (const [key, v] of Object.entries(n)) {
      if (['loc', 'trailingComments', 'leadingComments', 'innerComments', 'extra'].includes(key)) {
        continue
      }
      if (Array.isArray(v)) {
        for (const child of v) {
          visit(child, [...parents, n])
        }
      } else if (v && typeof v === 'object' && v.type) {
        visit(v, [...parents, n])
      }
    }
  }
  visit(tree, [])
  for (const [start, end, text] of edits.sort((a, b) => b[0] - a[0])) {
    code = code.slice(0, start) + text + code.slice(end)
  }
  return edits.length
    ? 'import {label as __acwLabel} from ' +
        JSON.stringify(resolve('src/language.ts')) +
        ';\n' +
        code
    : code
}
export const localization = {
  name: 'desktop-language',
  setup(build) {
    build.onLoad({ filter: /(?:\.tsx|[/\\]web[/\\]work\.js)$/ }, ({ path }) => {
      if (path.includes('node_modules')) {
        return
      }
      return {
        contents: localize(readFileSync(path, 'utf8'), path),
        loader: path.endsWith('tsx') ? 'tsx' : 'js',
      }
    })
  },
}
