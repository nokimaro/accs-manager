import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { proxyFixture } from '@/test/fixtures'
import { json, renderWithClient } from '@/test/render'
import { DeleteExpiredButton } from './delete-expired-button'

afterEach(() => vi.unstubAllGlobals())

const bound = { id: 'a1', label: 'Первый', phone: null, username: null }
const expiredFree1 = proxyFixture({ id: 'p1', status: 'expired' })
const expiredFree2 = proxyFixture({ id: 'p2', status: 'expired', source: 'manual' })
const expiredBound = proxyFixture({ id: 'p3', status: 'expired', accounts: [bound] })
const live = proxyFixture({ id: 'p4' })

describe('DeleteExpiredButton', () => {
  it('deletes expired proxies without accounts after a confirmation', async () => {
    const fetchMock = vi.fn(async () => json({ deleted: 2 }))
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderWithClient(<DeleteExpiredButton proxies={[expiredFree1, expiredFree2, expiredBound, live]} />)

    await user.click(screen.getByRole('button', { name: 'Удалить истёкшие (2)' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить истёкшие прокси?' })
    expect(fetchMock).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Удалить' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/proxies/expired')
    expect(init.method).toBe('DELETE')
    expect(await screen.findByText('Удалено 2 прокси')).toBeInTheDocument()
  })

  it('is absent when no expired proxy is free', () => {
    renderWithClient(<DeleteExpiredButton proxies={[expiredBound, live]} />)
    expect(screen.queryByRole('button', { name: /Удалить истёкшие/ })).toBeNull()
  })
})
