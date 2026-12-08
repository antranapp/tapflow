import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import type { ReactNode } from 'react'
import { BreadcrumbProvider } from '@/hooks/useBreadcrumb'
import { MacResources } from '@/src/pages/MacResources'
import { withQuery } from './withQuery'
import type { BrowserInbound, SessionInfo } from '@/lib/types'

let deliver: ((msg: BrowserInbound) => void) | null = null
vi.mock('@/hooks/useRelay', () => ({
  useRelay: (onMessage: (msg: BrowserInbound) => void) => { deliver = onMessage; return { send: vi.fn(), connected: true } },
}))
vi.mock('@visx/responsive', () => ({
  ParentSize: ({ children }: { children: (size: { width: number; height: number }) => ReactNode }) => children({ width: 600, height: 220 }),
}))
let role = 'Admin'
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 1, email: 'a@x', displayName: null, avatarUrl: null, role }, loading: false }) }))

let targets: Array<{ agentKey: string; agentName: string; platform: string }> = []
let known = ['studio-mac']

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn((input: string) => {
    if (input === '/api/v1/agents') return Promise.resolve(new Response(JSON.stringify(known)))
    if (input === '/api/v1/agents/helpers') return Promise.resolve(new Response(JSON.stringify({ agents: targets })))
    if (input.endsWith('/helpers')) {
      return Promise.resolve(new Response(JSON.stringify({ scope: { platform: input.includes('/android/') ? 'android' : 'ios', account: 'qa' }, helpers: [] })))
    }
    return Promise.resolve(new Response('[]'))
  }))
})
afterEach(() => { vi.unstubAllGlobals(); role = 'Admin'; targets = []; known = ['studio-mac'] })

async function show(sessions: SessionInfo[] = []) {
  render(withQuery(<BreadcrumbProvider><MacResources /></BreadcrumbProvider>))
  await act(async () => { deliver?.({ type: 'agents:listed', sessions } as BrowserInbound) })
}

describe('Mac Resources: optional helpers', () => {
  it('an Admin gets one card per platform agent of the selected Mac the relay lists', async () => {
    targets = [{ agentKey: 'mac-1', agentName: 'studio-mac', platform: 'ios' }, { agentKey: 'mac-1', agentName: 'studio-mac', platform: 'android' },
      { agentKey: 'mac-2', agentName: 'other-mac', platform: 'ios' }]
    await show()
    expect(await screen.findByRole('heading', { name: 'Optional helpers' })).toBeInTheDocument()
    expect(await screen.findByText(/iOS agent — optional helpers/)).toBeInTheDocument()
    expect(screen.getByText(/Android agent — optional helpers/)).toBeInTheDocument()
    // Another Mac's agent is not on this Mac's page.
    expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/mac-2/'))).toBe(false)
  })

  // Review finding 3: a Mac whose agent has no devices and has never reported resources is still reachable.
  it('an agent with no devices, on a Mac never seen before, is listed and gets its card', async () => {
    known = []
    targets = [{ agentKey: 'mac-9', agentName: 'empty-mac', platform: 'android' }]
    await show([])
    expect(await screen.findByRole('heading', { name: 'empty-mac' })).toBeInTheDocument()
    expect(await screen.findByText(/Android agent — optional helpers/)).toBeInTheDocument()
  })

  it('an agent the relay does not list (one that predates the setting) gets no card', async () => {
    await show()
    await screen.findByRole('heading', { name: 'studio-mac' })
    expect(screen.queryByRole('heading', { name: 'Optional helpers' })).not.toBeInTheDocument()
  })

  // Follow-up finding 5: the list is asked again on the page's live cadence, both ways.
  it('an agent that connects while the page is open appears, and one that leaves disappears, on the live cadence', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      known = []
      await show([])
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(screen.queryByRole('heading', { name: 'empty-mac' })).not.toBeInTheDocument()
      targets = [{ agentKey: 'mac-9', agentName: 'empty-mac', platform: 'android' }]
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(await screen.findByRole('heading', { name: 'empty-mac' })).toBeInTheDocument()
      expect(await screen.findByText(/Android agent — optional helpers/)).toBeInTheDocument()
      targets = []
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(screen.queryByText(/Android agent — optional helpers/)).not.toBeInTheDocument()
    } finally { vi.useRealTimers() }
  })

  it('a non-Admin sees no helper settings and the page asks for none', async () => {
    role = 'Developer'
    targets = [{ agentKey: 'mac-1', agentName: 'studio-mac', platform: 'ios' }]
    await show()
    await screen.findByRole('heading', { name: 'studio-mac' })
    expect(screen.queryByRole('heading', { name: 'Optional helpers' })).not.toBeInTheDocument()
    expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/helpers'))).toBe(false)
  })
})
