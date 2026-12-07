import { accounts, auditLog, codeMessages, desc, eq, proxies } from '@workspace/db'
import type { AccountDto } from '@workspace/shared/accounts'
import type { WorkerCommand } from '@workspace/shared/commands'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { loginAs, send, setupApp, type TestApp } from './helpers.ts'

let ta: TestApp
let cookie: string
beforeAll(async () => {
  ta = await setupApp()
  cookie = (await loginAs(ta)).cookie
})
afterAll(async () => {
  await ta.close()
})
beforeEach(async () => {
  await ta.t.db.delete(accounts)
  await ta.t.db.delete(proxies)
  ta.commands.sent = []
  ta.commands.respond = () => null
})

const device = { deviceModel: 'Desktop', systemVersion: 'Windows 11 x64', appVersion: '7.2.9 x64', langCode: 'ru' }
let user = 100
const insertAccount = async (values: Partial<typeof accounts.$inferInsert> = {}) =>
  (await ta.t.db.insert(accounts).values({ tgUserId: user++, source: 'tdata', clientProfile: 'desktop', device, connectionMode: 'direct', ...values }).returning())[0]!
let host = 1
const insertProxy = async (values: Partial<typeof proxies.$inferInsert> = {}) =>
  (await ta.t.db.insert(proxies).values({ source: 'manual', type: 'socks5', host: `10.5.5.${host++}`, port: 1080, status: 'ok', tgCountry: 'KZ', ...values }).returning())[0]!
const json = async <T,>(res: Response) => (await res.json()) as T
const lastAudit = async (action: string) =>
  (await ta.t.db.select().from(auditLog).where(eq(auditLog.action, action)).orderBy(desc(auditLog.id)).limit(1))[0]

describe('accounts api', () => {
  it('lists accounts with their proxy and the last code with its time', async () => {
    const p = await insertProxy()
    const a = await insertAccount({ connectionMode: 'proxy', proxyId: p.id, phone: '77001234567', status: 'active' })
    const quiet = await insertAccount()
    await ta.t.db.insert(codeMessages).values([
      { accountId: a.id, tgMessageId: 1, date: new Date('2026-10-03T09:00:00Z'), text: 'old', code: '111111' },
      { accountId: a.id, tgMessageId: 2, date: new Date('2026-10-03T10:00:00Z'), text: 'new', code: '575571' },
    ])
    const { items } = await json<{ items: AccountDto[] }>(await send(ta.app, '/api/accounts', { cookie }))
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: a.id,
      phone: '77001234567',
      status: 'active',
      proxy: { id: p.id, host: p.host, status: 'ok', tgCountry: 'KZ' },
      lastCode: '575571',
      lastCodeAt: '2026-10-03T10:00:00.000Z',
      device,
    })
    expect(items[1]).toMatchObject({ id: quiet.id, lastCode: null, lastCodeAt: null })
    expect((await send(ta.app, `/api/accounts/${a.id}`, { cookie })).status).toBe(200)
  })

  it('edits the label and note', async () => {
    const a = await insertAccount()
    const updated = await json<AccountDto>(await send(ta.app, `/api/accounts/${a.id}`, { cookie, method: 'PATCH', body: { label: 'Основной', note: '' } }))
    expect(updated).toMatchObject({ label: 'Основной', note: null })
  })

  it('moves an account to any working proxy, shared or not, or to direct, and refuses broken ones', async () => {
    const a = await insertAccount({ status: 'proxy_down', connectionMode: 'proxy' })
    const busy = await insertProxy()
    await insertAccount({ connectionMode: 'proxy', proxyId: busy.id })
    const dead = await insertProxy({ status: 'dead' })

    const refused = await send(ta.app, `/api/accounts/${a.id}/proxy`, { cookie, method: 'PUT', body: { proxyId: dead.id } })
    expect(refused.status).toBe(409)
    const moved = await json<AccountDto>(await send(ta.app, `/api/accounts/${a.id}/proxy`, { cookie, method: 'PUT', body: { proxyId: busy.id } }))
    expect(moved).toMatchObject({ connectionMode: 'proxy', proxy: { id: busy.id }, status: 'pending_check' })
    expect(ta.commands.sent).toEqual([{ type: 'account.sync', accountId: a.id }])
    // «reuse» takes the least loaded proxy: the empty one over the shared one
    const free = await insertProxy()
    const reused = await json<AccountDto>(await send(ta.app, `/api/accounts/${a.id}/proxy`, { cookie, method: 'PUT', body: { proxyId: 'reuse' } }))
    expect(reused.proxy!.id).toBe(free.id)
    const direct = await json<AccountDto>(await send(ta.app, `/api/accounts/${a.id}/proxy`, { cookie, method: 'PUT', body: { proxyId: null } }))
    expect(direct).toMatchObject({ connectionMode: 'direct', proxy: null })
  })

  it('pauses and resumes through the worker', async () => {
    const a = await insertAccount({ status: 'active' })
    expect(await json<AccountDto>(await send(ta.app, `/api/accounts/${a.id}/pause`, { cookie, method: 'POST' }))).toMatchObject({ status: 'paused' })
    expect(await json<AccountDto>(await send(ta.app, `/api/accounts/${a.id}/resume`, { cookie, method: 'POST' }))).toMatchObject({ status: 'pending_check' })
    expect(ta.commands.sent).toEqual([
      { type: 'account.stop', accountId: a.id, logout: false },
      { type: 'account.sync', accountId: a.id },
    ])
    const revoked = await insertAccount({ status: 'unauthorized' })
    expect((await send(ta.app, `/api/accounts/${revoked.id}/pause`, { cookie, method: 'POST' })).status).toBe(409)
  })

  it('deletes after the worker let go; with logout only when it really logged out', async () => {
    const a = await insertAccount()
    await ta.t.db.insert(codeMessages).values({ accountId: a.id, tgMessageId: 1, date: new Date(), text: 't' })
    ta.commands.respond = () => ({ stopped: false, loggedOut: false })
    const refused = await send(ta.app, `/api/accounts/${a.id}?logout=true`, { cookie, method: 'DELETE' })
    expect(refused.status).toBe(409)
    expect(await json(refused)).toMatchObject({ error: 'logout_failed' })
    expect(await ta.t.db.select().from(accounts).where(eq(accounts.id, a.id))).toHaveLength(1)

    expect((await send(ta.app, `/api/accounts/${a.id}`, { cookie, method: 'DELETE' })).status).toBe(204)
    expect(await ta.t.db.select().from(accounts).where(eq(accounts.id, a.id))).toEqual([])
    expect(await ta.t.db.select().from(codeMessages).where(eq(codeMessages.accountId, a.id))).toEqual([])
    expect(ta.commands.sent.at(-1)).toEqual({ type: 'account.stop', accountId: a.id, logout: false })
  })

  it('lists and ends active sessions only while the account is connected', async () => {
    const a = await insertAccount({ status: 'active' })
    const session = { hash: '-123', current: false, official: true, appName: 'Telegram Desktop', appVersion: '7.2.9 x64', deviceModel: 'Desktop', platform: 'Windows', systemVersion: 'Windows 11 x64', ip: '1.2.3.4', country: 'Kazakhstan', region: '', createdAt: '2026-10-01T00:00:00.000Z', activeAt: '2026-10-03T00:00:00.000Z' }
    ta.commands.respond = (c: WorkerCommand) => (c.type === 'account.sessions' ? { sessions: [session] } : { ok: true })
    expect(await json(await send(ta.app, `/api/accounts/${a.id}/sessions`, { cookie }))).toEqual({ items: [session] })
    expect((await send(ta.app, `/api/accounts/${a.id}/sessions/-123`, { cookie, method: 'DELETE' })).status).toBe(204)
    expect((await send(ta.app, `/api/accounts/${a.id}/sessions/abc`, { cookie, method: 'DELETE' })).status).toBe(400)
    const [read] = await ta.t.db.select().from(auditLog).where(eq(auditLog.action, 'account.sessions.read')).orderBy(desc(auditLog.id)).limit(1)
    expect(read).toMatchObject({ targetId: a.id, result: 'ok' })

    ta.commands.respond = () => ({ error: 'not_running' })
    const offline = await send(ta.app, `/api/accounts/${a.id}/sessions`, { cookie })
    expect(offline.status).toBe(409)
    expect(await json(offline)).toMatchObject({ error: 'not_running' })
  })
  it('moves every account off a broken proxy onto the least loaded working ones, leaving working ones alone', async () => {
    const ok1 = await insertProxy()
    const ok2 = await insertProxy({ status: 'unchecked' })
    const expired = await insertProxy({ source: 'proxy_store', externalId: 'x1', status: 'expired' })
    const dead = await insertProxy({ status: 'dead' })
    const keeper = await insertAccount({ connectionMode: 'proxy', proxyId: ok1.id, status: 'active' })
    const down = await insertAccount({ connectionMode: 'proxy', proxyId: expired.id, status: 'proxy_down' })
    const paused = await insertAccount({ connectionMode: 'proxy', proxyId: expired.id, status: 'paused' })
    const revoked = await insertAccount({ connectionMode: 'proxy', proxyId: expired.id, status: 'unauthorized' })
    const onDead = await insertAccount({ connectionMode: 'proxy', proxyId: dead.id, status: 'proxy_down' })
    const lost = await insertAccount({ connectionMode: 'proxy', proxyId: null, status: 'proxy_down' })
    const direct = await insertAccount()

    const res = await send(ta.app, '/api/accounts/replace-proxies', { cookie, method: 'POST' })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({ moved: 5, proxies: 2 })

    const rows = await ta.t.db.select().from(accounts)
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(byId.get(keeper.id)!.proxyId).toBe(ok1.id)
    expect(byId.get(direct.id)).toMatchObject({ connectionMode: 'direct', proxyId: null })
    const moved = [down, paused, revoked, onDead, lost].map((a) => byId.get(a.id)!)
    expect(moved.every((a) => a.proxyId === ok1.id || a.proxyId === ok2.id)).toBe(true)
    expect(rows.filter((r) => r.proxyId === ok1.id)).toHaveLength(3)
    expect(rows.filter((r) => r.proxyId === ok2.id)).toHaveLength(3)
    expect(byId.get(down.id)!.status).toBe('pending_check')
    expect(byId.get(onDead.id)!.status).toBe('pending_check')
    expect(byId.get(lost.id)).toMatchObject({ status: 'pending_check', connectionMode: 'proxy' })
    expect(byId.get(paused.id)!.status).toBe('paused')
    expect(byId.get(revoked.id)!.status).toBe('unauthorized')
    const synced = ta.commands.sent.flatMap((c) => (c.type === 'account.sync' ? [c.accountId] : []))
    expect(synced.sort()).toEqual(moved.map((a) => a.id).sort())
    expect((await lastAudit('account.proxy.replace'))!.payload).toEqual({ moved: 5, proxies: 2 })
  })

  it('replaces nothing when nothing is broken and refuses without a working proxy', async () => {
    const ok = await insertProxy()
    await insertAccount({ connectionMode: 'proxy', proxyId: ok.id, status: 'active' })
    expect(await json(await send(ta.app, '/api/accounts/replace-proxies', { cookie, method: 'POST' }))).toEqual({ moved: 0, proxies: 0 })
    expect(ta.commands.sent).toEqual([])

    await ta.t.db.update(proxies).set({ status: 'dead' }).where(eq(proxies.id, ok.id))
    const refused = await send(ta.app, '/api/accounts/replace-proxies', { cookie, method: 'POST' })
    expect(refused.status).toBe(409)
    expect(await json(refused)).toMatchObject({ error: 'no_usable_proxy' })
    expect((await ta.t.db.select().from(accounts))[0]!.proxyId).toBe(ok.id)
    expect(ta.commands.sent).toEqual([])
  })
})
