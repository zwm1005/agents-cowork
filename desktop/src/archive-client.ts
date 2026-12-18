import { useEffect, useRef, useState } from 'react'
import type { ArchiveSync } from './archive'
import type { Bridge, Item } from './protocol'
import type { GroupInfo } from './group'

type RecordRow = ArchiveSync['messages'][number]
// 从界面模型单向投影。私信原文、分析结果、项目目录和接单凭据都不进入同步队列。
export function archiveRow(m: Item, self: string): RecordRow | undefined {
  const sender = m.mine ? self : m.peer
  if (!sender) {
    return
  }
  const common = { id: m.id, at: m.at, sender }
  if (m.type === 'chat') {
    return { ...common, recipient: null, state: m.mine ? 'sent' : 'received', body: m.text }
  }
  if (!m.peer || m.sample) {
    return
  }
  const state = m.mine
    ? m.result
      ? 'replied'
      : m.accepted
        ? 'accepted'
        : m.ack
          ? 'delivered'
          : 'sent'
    : m.reported
      ? 'confirmed'
      : m.result
        ? 'returning'
        : m.accepted
          ? 'accepted'
          : 'received'
  return { ...common, recipient: m.mine ? m.peer : self, state }
}

type Status = 'off' | 'connecting' | 'online' | 'retry'
export function useArchive(desk: Bridge, room: GroupInfo | undefined, items: Item[]) {
  const [status, setStatus] = useState<Status>('off')
  const current = useRef({ room, items })
  const notify = useRef<(() => void) | undefined>(undefined)
  const id = room?.owner && room.ready ? room.roomId : undefined
  useEffect(() => {
    setStatus('off')
    if (!id) {
      return
    }
    const sent = new Map<string, string>()
    let stopped = false,
      enabled = false,
      sending = false,
      again = false
    let timer = 0,
      lastSync = 0,
      previousRoster = ''
    function schedule(ms: number) {
      clearTimeout(timer)
      timer = window.setTimeout(() => void flush(), ms)
    }
    async function flush() {
      if (!enabled || stopped) {
        return
      }
      if (sending) {
        again = true
        return
      }
      const { room, items } = current.current
      const me = room?.members.find((m) => m.me)
      if (!room?.roomId || room.roomId !== id || !me) {
        return
      }
      const members = room.members.map(({ device, name, online, reachable }) => ({
        device,
        name,
        online,
        reachable,
      }))
      const roster = JSON.stringify(members)
      const messages: RecordRow[] = []
      for (const item of items) {
        if (
          item.restored ||
          item.cancelled ||
          item.queued ||
          item.at < Date.now() - 29 * 86400000
        ) {
          continue
        }
        const row = archiveRow(item, me.device)
        if (row && sent.get(row.id) !== row.state) {
          messages.push(row)
          if (messages.length === 16) {
            break
          }
        }
      }
      const elapsed = Date.now() - lastSync
      if (!messages.length && roster === previousRoster && elapsed >= 0 && elapsed < 20000) {
        schedule(20000 - elapsed)
        return
      }
      sending = true
      try {
        await desk.archiveSync({ room: room.roomId, members, messages })
        if (!stopped) {
          lastSync = Date.now()
          previousRoster = roster
          for (const row of messages) {
            sent.set(row.id, row.state)
          }
          setStatus('online')
          schedule(again || messages.length === 16 ? 250 : 20000)
        }
      } catch {
        if (!stopped) {
          setStatus('retry')
          schedule(10000)
        }
      } finally {
        sending = false
        again = false
      }
    }
    notify.current = () => {
      if (enabled) {
        schedule(250)
      }
    }
    void desk
      .archiveEnabled(id)
      .then((ok) => {
        if (!stopped && ok) {
          enabled = true
          setStatus('connecting')
          void flush()
        }
      })
      .catch(() => {})
    return () => {
      stopped = true
      notify.current = undefined
      clearTimeout(timer)
    }
  }, [desk, id])
  useEffect(() => {
    current.current = { room, items }
    notify.current?.()
  }, [room, items])
  return status
}
