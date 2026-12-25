import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

export async function localRelay(t, tcpOnly = false) {
  const port = 40000 + Math.floor(Math.random() * 9000)
  const secret = randomBytes(20).toString('hex')
  const child = spawn(
    '/opt/homebrew/bin/turnserver',
    [
      '-n',
      '--no-tls',
      ...(tcpOnly ? ['--no-udp'] : []),
      '-L',
      '127.0.0.1',
      '-E',
      '127.0.0.1',
      '-p',
      String(port),
      '--lt-cred-mech',
      '--realm',
      'local.test',
      '--user',
      'desk:' + secret,
      '--allow-loopback-peers',
      '--no-multicast-peers',
      '--min-port=50120',
      '--max-port=50160',
      '--log-file=stdout',
      '--pidfile=/dev/null',
    ],
    { stdio: 'ignore' }
  )
  t.after(() => child.kill('SIGTERM'))
  await delay(700)
  assert.equal(child.exitCode, null)
  return {
    username: 'desk',
    password: secret,
    turn: 'turn:127.0.0.1:' + port,
    relayOnly: true,
  }
}
