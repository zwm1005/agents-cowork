import { after } from 'node:test'
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { buildSync } from 'esbuild'
import { setTimeout as delay } from 'node:timers/promises'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-agent-')))
after(() => rmSync(base, { recursive: true, force: true }))
const outfile = join(base, 'agent.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents:
      ['contracts', 'journal', 'workspace-lock', 'service']
        .map((name) => "export * from './src/agents/" + name + "'")
        .join('\n') + "\nexport * from './src/auto-errors'",
  },
  platform: 'node',
  target: 'node22',
  bundle: true,
  format: 'cjs',
  outfile,
})
export const api = createRequire(import.meta.url)(outfile)
export const actor = (entry = 'group', principal = 'peer', scopeId = 'room') => ({
  entry,
  principal,
  scopeId,
  grantRevision: 1,
})
export const admin = actor('local', 'owner', 'computer')
export const local = (requestId = 'job', agentRef = 'codex') => ({
  target: 'local',
  requestId,
  agentRef,
  text: '定位问题',
  workspaceRef: 'work',
})
export const remote = (requestId = 'out') => ({
  target: 'remoteText',
  requestId,
  agentRef: 'remote',
  text: '只发给知识库的这条文字',
})
export const done = (text) => ({ state: 'completed', answer: { outcome: 'answer', text } })
export async function until(check) {
  const stop = Date.now() + 3000
  for (;;) {
    const value = await check()
    if (value) {
      return value
    }
    if (Date.now() >= stop) {
      throw Error('等待事件超时')
    }
    await delay(5)
  }
}
export async function collect(service, ctx, item, after = 0) {
  const { runId } = await item
  const result = []
  for await (const event of service.events(ctx, runId, after)) {
    result.push(event)
  }
  return result
}

export function fixture(t, options = {}) {
  const dir = mkdtempSync(join(base, 'case-'))
  const root = join(dir, 'root')
  mkdirSync(root)
  const file = join(dir, 'runs.sqlite')
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  const journal = new api.RunJournal(db)
  const workspaces = api.createWorkspaceLock(dir)
  const runs = [],
    prompts = [],
    claims = [],
    analysis = []
  const allowed = [
    'start',
    'resume',
    'image',
    'approval',
    'stream',
    'cancel',
    'shared',
    'steer',
    'history',
    'fork',
  ]
  const standard = ['start', 'remoteText', 'outboundConfirm', 'cancel', 'taskQuery', 'supplement']
  const grants = ['codex', 'claude', 'acp', 'dsh'].map((kind) => ({
    mode: 'local',
    identity: kind + '-v1',
    agent: { agentRef: kind, kind, label: kind, features: allowed },
    workspaceRef: 'work',
    root,
    allowed,
  }))
  grants.push(
    {
      mode: 'remoteText',
      identity: 'remote-v1',
      agent: { agentRef: 'remote', kind: 'a2a', label: '知识库', features: standard },
      destination: 'https://knowledge.example/a2a',
      allowed: standard,
    },
    {
      mode: 'analysis',
      identity: 'codex-v1',
      agent: {
        agentRef: 'codex',
        kind: 'codex',
        label: '隔离分析',
        features: ['isolatedAnalysis'],
      },
      purposes: ['intent', 'boardDraft', 'groupRead', 'incoming'],
      allowed: ['isolatedAnalysis'],
    }
  )
  const drivers = Object.fromEntries(
    grants
      .filter((g) => g.mode === 'local')
      .map(({ agent }) => [
        agent.kind,
        async (input) => {
          runs.push(input)
          return done(agent.kind)
        },
      ])
  )
  const setup = {
    journal,
    workspaces,
    drivers,
    approvalMs: 1000,
    stopMs: 50,
    authorize: async (ctx) => (ctx.grantRevision === 1 ? grants : []),
    notifyOwner: (runId, ctx, request) => prompts.push({ runId, ctx, request }),
    isOwner: (who) => who.principal === admin.principal && who.scopeId === admin.scopeId,
    reserve: (ctx, id) => claims.push([ctx, id]),
    remote: async (input) => {
      runs.push(input)
      return done('已收到')
    },
    isolated: async (input) => {
      analysis.push(input)
      return input.req.purpose === 'intent'
        ? { intent: 'task', question: '', chatReply: '' }
        : { outcome: 'completed', summary: '分析完成' }
    },
    ...options,
  }
  const service = new api.UnifiedAgentService(setup)
  return {
    dir,
    root,
    file,
    db,
    service,
    journal,
    workspaces,
    grants,
    runs,
    analysis,
    prompts,
    claims,
    setup,
  }
}
