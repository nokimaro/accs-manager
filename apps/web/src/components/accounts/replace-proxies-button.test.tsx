import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accountFixture } from '@/test/fixtures'
import { json, renderWithClient } from '@/test/render'
import { ReplaceProxiesButton } from './replace-proxies-button'

afterEach(() => vi.unstubAllGlobals())

const proxyRef = (status: 'ok' | 'expired' | 'dead') => ({ id: `p-${status}`, type: 'socks5' as const, host: '194.53.188.10', port: 50101, status, tgCountry: 'KZ' })
const onExpired = accountFixture({ id: 'a1', proxy: proxyRef('expired'), status: 'proxy_down' })
const onDead = accountFixture({ id: 'a2', proxy: proxyRef('dead'), status: 'paused' })
const working = accountFixture({ id: 'a3', proxy: proxyRef('ok') })
const direct = accountFixture({ id: 'a4', connectionMode: 'direct', proxy: null })

describe('ReplaceProxiesButton', () => {
  it('moves accounts off broken proxies after a confirmation', async () => {
    const fetchMock = vi.fn(async () => json({ moved: 2, proxies: 1 }))
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderWithClient(<ReplaceProxiesButton accounts={[onExpired, onDead, working, direct]} />)

    await user.click(screen.getByRole('button', { name: 'Заменить нерабочие прокси (2)' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Заменить нерабочие прокси?' })
    expect(within(dialog).getByText(/2 аккаунта на истёкших, мёртвых или отключённых прокси/)).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()

    await user.click(within(dialog).getByRole('button', { name: 'Заменить' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/accounts/replace-proxies')
    expect(init.method).toBe('POST')
    expect(await screen.findByText('Перенесено 2 аккаунта на 1 прокси')).toBeInTheDocument()
  })

  it('shows the server refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'no_usable_proxy', message: 'Нет ни одного рабочего прокси — добавьте прокси' }, 409)))
    const user = userEvent.setup()
    renderWithClient(<ReplaceProxiesButton accounts={[onExpired]} />)
    await user.click(screen.getByRole('button', { name: 'Заменить нерабочие прокси (1)' }))
    await user.click(within(await screen.findByRole('alertdialog', { name: 'Заменить нерабочие прокси?' })).getByRole('button', { name: 'Заменить' }))
    expect(await screen.findByText('Нет ни одного рабочего прокси — добавьте прокси')).toBeInTheDocument()
  })

  it('is absent when every proxy works', () => {
    renderWithClient(<ReplaceProxiesButton accounts={[working, direct]} />)
    expect(screen.queryByRole('button', { name: /Заменить нерабочие прокси/ })).toBeNull()
  })
})
