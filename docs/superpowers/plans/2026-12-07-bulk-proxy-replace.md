# Массовая замена нерабочих прокси и удаление истёкших — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** одной кнопкой посадить все аккаунты с нерабочими прокси на рабочие (равномерно), одной кнопкой удалить истёкшие прокси без аккаунтов.

**Architecture:** два новых эндпоинта API поверх существующих `proxyLoads`/`takeLeastLoaded` и правила `isProxyUsable`; правило «рабочий статус» переезжает в `@workspace/shared`, чтобы веб считал кнопку так же, как сервер. Две кнопки с подтверждением в шапках страниц «Аккаунты» и «Прокси».

**Tech Stack:** Hono 4, Drizzle 0.45, Zod 4, React 19 + TanStack Query, shadcn (Base UI) AlertDialog, Vitest + testcontainers.

**Spec:** `docs/superpowers/specs/2026-12-07-bulk-proxy-replace-design.md`

## Global Constraints

- Node 26: `fnm exec --using=26 <команда>`. Серверный TS — `erasableSyntaxOnly`, импорты с `.ts`, `import type` для типов.
- Drizzle-операторы — только из `@workspace/db`.
- UI — только существующие компоненты `packages/ui` (AlertDialog, Button уже есть). Тексты UI — по-русски.
- Аккаунты на рабочих прокси не трогаются (IP не прыгает). Прокси с аккаунтами не удаляются.
- Мутирующие роуты — через `audited(...)`; payload аудита ставит обработчик.
- Коммиты — Conventional Commits.

## Review Focus

- Аккаунт в режиме `proxy` без прокси (`proxyId = null`) — тоже «требует замены» (тест в задаче 1).
- Аккаунты `paused`/`unauthorized` переезжают, но статус не меняется; в `pending_check` переходит только `proxy_down` (тест в задаче 1).
- Нет ни одного рабочего прокси — 409, ни один аккаунт не изменён (тест в задаче 1).
- `DELETE /proxies/expired` не должен матчиться в `DELETE /proxies/:id` (uuid-валидация вернула бы 400) (тест в задаче 2).
- Истёкший прокси с аккаунтом не удаляется ни массово, ни поштучно (тест в задаче 2).

---

### Task 1: Общее правило и `POST /api/accounts/replace-proxies`

**Files:**
- Modify: `packages/shared/src/proxies.ts` — `USABLE_PROXY_STATUSES`
- Modify: `packages/shared/src/accounts.ts` — `needsNewProxy`, `replaceProxiesResult`
- Modify: `apps/api/src/services/accounts.ts` — убрать локальную `USABLE_PROXY_STATUSES`, хелпер привязки, `replaceBrokenProxies`
- Modify: `apps/api/src/routes/accounts.ts` — роут
- Test: `apps/api/test/accounts.test.ts`

**Interfaces:**
- Produces (shared/proxies): `export const USABLE_PROXY_STATUSES = ['ok', 'unchecked', 'failing'] as const satisfies readonly ProxyStatus[]`
- Produces (shared/accounts): `export function needsNewProxy(a: Pick<AccountDto, 'connectionMode' | 'proxy'>): boolean` — `connectionMode === 'proxy'` и (`proxy === null` или статус прокси не в `USABLE_PROXY_STATUSES`).
- Produces (shared/accounts): `export const replaceProxiesResult = z.object({ moved: z.number(), proxies: z.number() })`, `export type ReplaceProxiesResult`.
- Produces (api): `replaceBrokenProxies(db: Db): Promise<ReplaceProxiesResult & { ids: string[] }>` — `ids` — перенесённые аккаунты; `proxies` — число различных прокси, на которые их посадили.

- [ ] **Step 1: Failing tests** в `describe('accounts api')`:

```ts
it('moves every account off a broken proxy onto the least loaded working ones, leaving working ones alone', async () => {
  const ok1 = await insertProxy()
  const ok2 = await insertProxy({ status: 'unchecked' })
  const expired = await insertProxy({ source: 'proxy_store', externalId: 'x1', status: 'expired' })
  const dead = await insertProxy({ status: 'dead' })
  const keeper = await insertAccount({ connectionMode: 'proxy', proxyId: ok1.id, status: 'active' })
  const down = await insertAccount({ connectionMode: 'proxy', proxyId: expired.id, status: 'proxy_down' })
  const paused = await insertAccount({ connectionMode: 'proxy', proxyId: expired.id, status: 'paused' })
  const dead1 = await insertAccount({ connectionMode: 'proxy', proxyId: expired.id, status: 'unauthorized' })
  const onDead = await insertAccount({ connectionMode: 'proxy', proxyId: dead.id, status: 'proxy_down' })
  const lost = await insertAccount({ connectionMode: 'proxy', proxyId: null, status: 'proxy_down' })
  const direct = await insertAccount()

  const res = await send(ta.app, '/api/accounts/replace-proxies', { cookie, method: 'POST' })
  expect(await json(res)).toEqual({ moved: 5, proxies: 2 })

  const rows = await ta.t.db.select().from(accounts)
  const byId = new Map(rows.map((r) => [r.id, r]))
  expect(byId.get(keeper.id)!.proxyId).toBe(ok1.id)
  expect(byId.get(direct.id)).toMatchObject({ connectionMode: 'direct', proxyId: null })
  const moved = [down, paused, dead1, onDead, lost].map((a) => byId.get(a.id)!)
  expect(moved.every((a) => a.proxyId === ok1.id || a.proxyId === ok2.id)).toBe(true)
  expect(rows.filter((r) => r.proxyId === ok1.id)).toHaveLength(3)
  expect(rows.filter((r) => r.proxyId === ok2.id)).toHaveLength(3)
  expect(byId.get(down.id)!.status).toBe('pending_check')
  expect(byId.get(onDead.id)!.status).toBe('pending_check')
  expect(byId.get(lost.id)).toMatchObject({ status: 'pending_check', connectionMode: 'proxy' })
  expect(byId.get(paused.id)!.status).toBe('paused')
  expect(byId.get(dead1.id)!.status).toBe('unauthorized')
  expect(ta.commands.sent.filter((c) => c.type === 'account.sync').map((c) => (c as { accountId: string }).accountId).sort()).toEqual(moved.map((a) => a.id).sort())
  expect((await lastAudit('account.proxy.replace'))!.payload).toEqual({ moved: 5, proxies: 2 })
})

it('replaces nothing when nothing is broken and refuses without a working proxy', async () => {
  const ok = await insertProxy()
  await insertAccount({ connectionMode: 'proxy', proxyId: ok.id, status: 'active' })
  expect(await json(await send(ta.app, '/api/accounts/replace-proxies', { cookie, method: 'POST' }))).toEqual({ moved: 0, proxies: 0 })
  expect(ta.commands.sent).toEqual([])

  await ta.t.db.update(proxies).set({ status: 'dead' }).where(eq(proxies.id, ok.id))
  const res = await send(ta.app, '/api/accounts/replace-proxies', { cookie, method: 'POST' })
  expect(res.status).toBe(409)
  expect(await json(res)).toMatchObject({ error: 'no_usable_proxy' })
  expect((await ta.t.db.select().from(accounts))[0]!.proxyId).toBe(ok.id)
})
```

`lastAudit` — как в `apps/api/test/proxies.test.ts:17-18` (перенести в файл или в `helpers.ts`). Формат тела ошибки (`error`/`code`) сверить с существующими 409-тестами файла.

- [ ] **Step 2:** `fnm exec --using=26 pnpm vitest run apps/api/test/accounts.test.ts` — новые тесты падают (404).
- [ ] **Step 3: Реализация.**
  - `USABLE_PROXY_STATUSES` и `needsNewProxy`/`replaceProxiesResult` — в shared; `isProxyUsable`/`proxyLoads` импортируют константу оттуда.
  - Вынести из `setAccountProxy` привязку в `bindProxy(db: Db, account: { id: string; status: AccountStatus }, proxyId: string | null): Promise<void>` (proxyId, connectionMode, `proxy_down` → `pending_check`); `setAccountProxy` и `replaceBrokenProxies` вызывают её.
  - `replaceBrokenProxies`: аккаунты `connectionMode = 'proxy'` с left join прокси, где `proxyId is null` или `disabledAt is not null` или статус не в `USABLE_PROXY_STATUSES`, по `createdAt`. Пусто — `{ moved: 0, proxies: 0, ids: [] }`. Иначе `loads = await proxyLoads(db)`; пусто — `DomainError(409, 'no_usable_proxy', 'Нет ни одного рабочего прокси — добавьте прокси')`; для каждого `takeLeastLoaded(loads)` + `bindProxy`. Всё в одной транзакции (`db.transaction`), если `Db` это позволяет; иначе последовательно.
  - Роут `.post('/accounts/replace-proxies', audited('account.proxy.replace', { payload: null }), …)`: `c.set('audit', { ...c.get('audit'), payload: result })`, `commands.send({ type: 'account.sync', accountId })` на каждый id, `bus.publish` `accounts.changed` с ids и `proxies.changed` с `[]` (только если `moved > 0`), ответ — `{ moved, proxies }`. Регистрировать до роутов с `/accounts/:id`.
- [ ] **Step 4:** тот же прогон + `apps/api/test/proxy-choice.test.ts` — зелёные.
- [ ] **Step 5: Commit** — `feat(api): replace broken proxies of all accounts with the least loaded working ones`

### Task 2: `DELETE /api/proxies/expired` и поштучное удаление истёкших из proxy-store

**Files:**
- Modify: `packages/shared/src/proxies.ts` — `deleteExpiredProxiesResult`
- Modify: `apps/api/src/services/proxies.ts` — `deleteExpiredProxies`, ослабить запрет в `deleteProxy`
- Modify: `apps/api/src/routes/proxies.ts`
- Modify: `AGENTS.md` — раздел «Воркер и Telegram», пункт о прокси
- Test: `apps/api/test/proxies.test.ts`

**Interfaces:**
- Produces (shared/proxies): `export const deleteExpiredProxiesResult = z.object({ deleted: z.number() })`, `export type DeleteExpiredProxiesResult`.
- Produces (api): `deleteExpiredProxies(db: Db): Promise<string[]>` — id удалённых.

- [ ] **Step 1: Failing tests** (хелперы вставки — как в файле):

```ts
it('deletes expired proxies without accounts, whatever their source', async () => {
  const storeFree = await insertProxy({ source: 'proxy_store', externalId: 'e1', status: 'expired' })
  const manualFree = await insertProxy({ status: 'expired' })
  const bound = await insertProxy({ source: 'proxy_store', externalId: 'e2', status: 'expired' })
  await insertAccount({ connectionMode: 'proxy', proxyId: bound.id, status: 'proxy_down' })
  const dead = await insertProxy({ status: 'dead' })
  const live = await insertProxy({ source: 'proxy_store', externalId: 'e3', status: 'ok' })

  const res = await send(ta.app, '/api/proxies/expired', { cookie, method: 'DELETE' })
  expect(await json(res)).toEqual({ deleted: 2 })
  expect((await ta.t.db.select().from(proxies)).map((p) => p.id).sort()).toEqual([bound.id, dead.id, live.id].sort())
  expect((await lastAudit('proxy.delete_expired'))!.payload).toEqual({ deleted: 2 })
  void storeFree, manualFree
})

it('deletes one expired proxy-store proxy but still only disables a live one', async () => {
  const expired = await insertProxy({ source: 'proxy_store', externalId: 'e4', status: 'expired' })
  const live = await insertProxy({ source: 'proxy_store', externalId: 'e5', status: 'ok' })
  expect((await send(ta.app, `/api/proxies/${expired.id}`, { cookie, method: 'DELETE' })).status).toBe(204)
  const refused = await send(ta.app, `/api/proxies/${live.id}`, { cookie, method: 'DELETE' })
  expect(refused.status).toBe(409)
  expect(await json(refused)).toMatchObject({ error: 'managed_by_sync' })
})
```

Если в файле нет `insertAccount` — добавить по образцу `apps/api/test/accounts.test.ts`. Существующий тест «protects bound and synced proxies» не должен сломаться: если он удаляет истёкший proxy-store прокси и ждёт 409 — поменять ему статус на `ok`.

- [ ] **Step 2:** `fnm exec --using=26 pnpm vitest run apps/api/test/proxies.test.ts` — падают.
- [ ] **Step 3: Реализация.** `deleteExpiredProxies`: `delete from proxies where status = 'expired' and not exists (select 1 from accounts where proxy_id = proxies.id) returning id`. `deleteProxy`: запрет `managed_by_sync` только при `source === 'proxy_store' && status !== 'expired'`. Роут `.delete('/proxies/expired', audited('proxy.delete_expired', { payload: null }), …)` — **до** `.delete('/proxies/:id')`; payload `{ deleted }`, `bus.publish({ type: 'proxies.changed', ids })` при `deleted > 0`. AGENTS.md, после «Отключить или удалить прокси с аккаунтами нельзя.»: две строки — «Заменить нерабочие прокси» (`POST /accounts/replace-proxies`, правило `USABLE_PROXY_STATUSES`) и «Удалить истёкшие» (`DELETE /proxies/expired`; истёкший proxy-store прокси можно удалить и поштучно, синк создаст его заново, если продавец вернёт).
- [ ] **Step 4:** тот же прогон — зелёный.
- [ ] **Step 5: Commit** — `feat(api): delete expired proxies without accounts, including proxy-store ones`

### Task 3: Кнопка «Заменить нерабочие прокси» на странице «Аккаунты»

**Files:**
- Create: `apps/web/src/components/accounts/replace-proxies-button.tsx`
- Modify: `apps/web/src/routes/_authed/accounts/index.tsx` — в `PageHeader actions` рядом с `AddAccountDialog`
- Test: `apps/web/src/routes/replace-proxies.test.tsx` (каркас — как `apps/web/src/routes/shared-proxies.test.tsx`: `FakeEventSource`, stub `fetch`, `createAppRouter`)

**Interfaces:**
- Consumes: `needsNewProxy`, `ReplaceProxiesResult` из `@workspace/shared/accounts`; `pluralRu` из `@workspace/shared/settings`.
- Produces: `export function ReplaceProxiesButton({ accounts }: { accounts: AccountDto[] }): React.ReactNode` — `null`, если `accounts.filter(needsNewProxy).length === 0`.

- [ ] **Step 1: Failing test**:

```ts
it('moves accounts off broken proxies after a confirmation', async () => {
  // accounts: два на expired-прокси, один на ok, один direct; POST /api/accounts/replace-proxies → { moved: 2, proxies: 1 }
  setup('/accounts')
  const button = await screen.findByRole('button', { name: 'Заменить нерабочие прокси (2)' })
  await user.click(button)
  const dialog = await screen.findByRole('dialog', { name: 'Заменить нерабочие прокси?' })
  await user.click(within(dialog).getByRole('button', { name: 'Заменить' }))
  expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/accounts/replace-proxies'), expect.objectContaining({ method: 'POST' }))
  expect(await screen.findByText('Перенесено 2 аккаунта на 1 прокси')).toBeInTheDocument()
})

it('has no replace button when every proxy works', async () => {
  // только аккаунты на ok-прокси и direct
  setup('/accounts')
  await screen.findByRole('heading', { name: 'Аккаунты' })
  expect(screen.queryByRole('button', { name: /Заменить нерабочие прокси/ })).toBeNull()
})
```

- [ ] **Step 2:** `fnm exec --using=26 pnpm vitest run apps/web/src/routes/replace-proxies.test.tsx` — падает.
- [ ] **Step 3: Реализация.** Кнопка `variant="outline"`; AlertDialog: заголовок «Заменить нерабочие прокси?», описание «N аккаунтов на истёкших, мёртвых или отключённых прокси получат рабочие: каждый — наименее загруженный из пула. Аккаунты на рабочих прокси не трогаются. Перенесённые переподключатся через новые прокси.» (N — с `pluralRu`), действие «Заменить» (`disabled` во время запроса). Успех — тост «Перенесено {moved} {аккаунт/аккаунта/аккаунтов} на {proxies} прокси», инвалидировать `accountsQueryOptions.queryKey` и `proxiesQueryOptions.queryKey`; ошибка — тост «Не удалось заменить прокси» с `ApiError.message`.
- [ ] **Step 4:** прогон — зелёный.
- [ ] **Step 5: Commit** — `feat(web): replace broken proxies of all accounts from the accounts page`

### Task 4: Кнопка «Удалить истёкшие» и поштучное удаление на странице «Прокси»

**Files:**
- Create: `apps/web/src/components/proxies/delete-expired-button.tsx`
- Modify: `apps/web/src/routes/_authed/proxies.tsx` — кнопка в `PageHeader actions` первой; пункт «Удалить» в меню строки (`:208-212`) показывать и для `p.source === 'proxy_store' && p.status === 'expired'`
- Test: `apps/web/src/routes/shared-proxies.test.tsx` (новые `it` в `describe('proxies page')`)

**Interfaces:**
- Consumes: `DeleteExpiredProxiesResult` из `@workspace/shared/proxies`, `pluralRu`.
- Produces: `export function DeleteExpiredButton({ proxies }: { proxies: ProxyDto[] }): React.ReactNode` — `null`, если нет `status === 'expired' && accounts.length === 0`.

- [ ] **Step 1: Failing tests**: (а) при двух истёкших свободных и одном истёкшем с аккаунтом есть кнопка «Удалить истёкшие (2)», подтверждение `dialog` «Удалить истёкшие прокси?» → «Удалить» → `DELETE /api/proxies/expired`, тост «Удалено 2 прокси»; (б) меню строки истёкшего proxy-store прокси без аккаунтов содержит пункт «Удалить» (меню открывать через `defaultOpen` или кликом по «Действия: …» — как в существующих тестах файла).
- [ ] **Step 2:** `fnm exec --using=26 pnpm vitest run apps/web/src/routes/shared-proxies.test.tsx` — падают.
- [ ] **Step 3: Реализация.** AlertDialog: «Удалить истёкшие прокси?», описание «K истёкших прокси без аккаунтов исчезнут из пула. Истёкшие прокси с аккаунтами останутся — сначала замените их аккаунтам прокси.», `AlertDialogAction variant="destructive"` «Удалить». Успех — тост «Удалено K прокси», инвалидировать `proxiesQueryOptions.queryKey`; ошибка — тост «Не удалось удалить прокси».
- [ ] **Step 4:** прогон — зелёный.
- [ ] **Step 5: Commit** — `feat(web): delete expired proxies from the proxies page`

### Финальная проверка (перед пушем)

- [ ] `fnm exec --using=26 pnpm lint && fnm exec --using=26 pnpm typecheck && fnm exec --using=26 pnpm test` — всё зелёное.
- [ ] `npx tsc -p e2e/tsconfig.json`; поднять dev и `E2E_BASE_URL=http://localhost:5173 pnpm e2e` — зелёный.
- [ ] `git diff main --stat` + просмотр диффа на секреты.
