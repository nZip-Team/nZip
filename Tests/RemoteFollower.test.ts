import './env'
import { expect, test } from 'bun:test'

import type { ServerWebSocket } from 'bun'

import type { SharedSessionData } from '../Server/Modules/Core'
import type Broadcaster from '../Server/WebSocket/Broadcaster'
import RemoteFollower from '../Server/WebSocket/RemoteFollower'
import type SessionRegistry from '../Server/WebSocket/Session'
import type { DownloadSession, WSDeps } from '../Server/WebSocket/Session'

test('a draining instance sends the clients it relays for to the instance that keeps serving', async () => {
  const state = { draining: false, closing: false }
  const shared: SharedSessionData = { id: '1', hash: 'h', downloadCompleted: false, isDownloading: true, downloadingBy: 'other', isAborting: false, createdAt: 0, lastActivityAt: Date.now() }
  const deps = { state, sessionStore: { get: async () => shared, tryAcquireLock: async () => false } } as unknown as WSDeps
  const closed: number[] = []
  const broadcaster = { send: () => {}, broadcast: () => {}, closeClients: (_session: DownloadSession, code: number) => void closed.push(code) } as unknown as Broadcaster
  const session = { id: '1', hash: 'h', clients: new Set([{ readyState: 1 } as ServerWebSocket]), downloadCompleted: false, isAborting: false } as unknown as DownloadSession
  const follower = new RemoteFollower(deps, {} as SessionRegistry, broadcaster, async () => {})

  follower.follow('1', session, 'test')
  state.draining = true
  for (let i = 0; i < 40 && closed.length === 0; i++) await Bun.sleep(50)
  follower.stop(session)

  expect(closed).toEqual([1012])
  expect(session.followTimer).toBeUndefined()
})
