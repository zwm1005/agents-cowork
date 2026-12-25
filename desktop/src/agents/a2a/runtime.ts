import type { DatabaseSync } from 'node:sqlite'
import type { Cipher } from '../../tasks/store'
import type { RegistryDriver, ProbeTarget } from '../registry'
import type { AgentIdentity } from '../policy'
import { digest } from '../journal'
import { createA2ADriver } from '../adapters/a2a'
import type { createRemoteAuth, BoundRemote } from './auth'
import { A2ATextClient, type RemoteScope } from './client'

type Auth = ReturnType<typeof createRemoteAuth>
type Options = {
  db: DatabaseSync
  vault: () => Cipher
  auth: Auth
  // 入口从当前群或设备授权重新解析 scope，不得信任业务请求提供的实例。
  authorize: (
    scope: RemoteScope,
    operation: 'send' | 'control'
  ) => Promise<AgentIdentity | undefined>
}

function account(bound: BoundRemote) {
  return bound.agentRef + ':' + bound.grantRevision
}

// 注册表拥有实例编号，凭据库另有绑定编号。二者不能混用；重绑必须重新探测和授权。
export function createRemoteRuntime({ db, vault, auth, authorize }: Options) {
  function verified(bindingRef: string) {
    const remote = auth.read(bindingRef)
    if (remote.status !== 'verified') {
      throw Error('远程凭据尚未验证或已失效')
    }
    return remote
  }
  function inspect({ definition }: ProbeTarget) {
    if (definition.source !== 'remote') {
      throw Error('需要已登记的远程服务')
    }
    return verified(definition.bindingRef)
  }
  const registration: RegistryDriver = {
    async inspect(target) {
      const remote = inspect(target)
      return {
        accountRef: account(remote),
        version: remote.discovery.version,
        fingerprint: digest([
          remote.discovery.bindingDigest,
          remote.endpointRevision,
          remote.credentialRevision,
          remote.grantRevision,
        ]),
      }
    },
    async probe(target) {
      inspect(target)
      // 仅复用已通过显式试运行的认证结论，探测本身不发送用户文字。
      return {
        features: ['start', 'remoteText', 'outboundConfirm', 'cancel', 'taskQuery', 'supplement'],
        authenticated: true,
        delegationVerified: true,
      }
    },
  }
  function binding(agent: AgentIdentity) {
    if (agent.kind !== 'a2a' || agent.source !== 'remote') {
      throw Error('未授权的远程服务')
    }
    const remote = verified(agent.accountRef.split(':')[0])
    if (account(remote) !== agent.accountRef) {
      throw Error('远程凭据修订已变化')
    }
    return remote
  }
  function destination(agent: AgentIdentity) {
    const { agentRef, revision, fingerprint } = agent
    return { agentRef, revision, fingerprint, endpoint: binding(agent).discovery.endpoint }
  }
  const client = new A2ATextClient({
    db,
    vault,
    async connect(scope, operation) {
      const agent = await authorize({ ...scope }, operation)
      if (!agent || agent.agentRef !== scope.agentRef) {
        return
      }
      const remote = binding(agent)
      const { agentRef, revision, fingerprint, accountRef } = agent
      return {
        agentRef,
        discovery: remote.discovery,
        endpointRevision: remote.endpointRevision,
        credentialRevision: remote.credentialRevision,
        fetchImpl: auth.fetchFor(remote, async () => {
          const now = await authorize({ ...scope }, operation)
          return (
            !!now &&
            now.agentRef === agentRef &&
            now.kind === 'a2a' &&
            now.source === 'remote' &&
            now.revision === revision &&
            now.fingerprint === fingerprint &&
            now.accountRef === accountRef
          )
        }),
      }
    },
  })
  return { registration, destination, client, run: createA2ADriver(client) }
}
