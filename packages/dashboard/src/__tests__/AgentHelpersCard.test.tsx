import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { AgentHelpersCard } from '@/components/macs/AgentHelpersCard'
import { withQuery } from './withQuery'
import type { AgentHelperState } from '@/lib/types'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const helper = (over: Partial<AgentHelperState>): AgentHelperState => ({
  id: 'ios-network-hook', label: 'iOS network library (DYLD_INSERT_LIBRARIES)', affects: 'Network on/off for iOS simulators',
  saved: true, running: true, runningSource: 'default', ...over,
})
const reply = (helpers: AgentHelperState[], status = 200) =>
  Promise.resolve(new Response(JSON.stringify({ scope: { platform: 'ios', account: 'qa' }, helpers }), { status }))

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => { fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock) })
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

const PATH = '/api/v1/agents/mac-1/ios/helpers'
const card = () => render(withQuery(<AgentHelpersCard agentKey="mac-1" platform="ios" agentName="studio-mac" />))

describe('AgentHelpersCard', () => {
  it('shows saved and running from the agent, and what turning it off affects; no restart notice when they agree', async () => {
    fetchMock.mockImplementation(() => reply([helper({})]))
    card()
    expect(await screen.findByText(/Saved: /)).toHaveTextContent('Saved: on · Running now: on')
    expect(screen.getByText(/When off: Network on\/off/)).toBeInTheDocument()
    expect(screen.getByText('qa')).toBeInTheDocument()
    expect(screen.queryByText('Restart needed')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith(PATH, { credentials: 'include' })
  })

  it('a save PUTs only that helper and says which agent and which simulators must restart', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => init?.method === 'PUT'
      ? reply([helper({ saved: false })])
      : reply([helper({})]))
    card()
    fireEvent.click(await screen.findByRole('switch', { name: /iOS network library/ }))
    await waitFor(() => expect(screen.getByText('Restart needed')).toBeInTheDocument())
    const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')!
    expect(put[0]).toBe(PATH)
    expect(JSON.parse((put[1] as RequestInit).body as string)).toEqual({ helpers: { 'ios-network-hook': false } })
    expect(screen.getByText(/Saved: /)).toHaveTextContent('Saved: off · Running now: on')
    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent(/Restart the iOS agent on studio-mac/)
    expect(notice).toHaveTextContent(/Simulators booted before then keep the network library/)
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Restart the iOS agent on studio-mac/))
  })

  it('a host override is explained and is not a pending restart', async () => {
    fetchMock.mockImplementation(() => reply([helper({ id: 'audio-tap', label: 'Audio tap helper', saved: true, running: false, runningSource: 'host-override' })]))
    card()
    expect(await screen.findByText(/Forced off on this Mac at start/)).toBeInTheDocument()
    expect(screen.queryByText('Restart needed')).not.toBeInTheDocument()
  })

  it('the relay\'s reason is shown when the agent cannot be asked', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ error: 'this agent predates helper settings; update tapflow on that Mac' }), { status: 409 })))
    card()
    expect(await screen.findByRole('alert')).toHaveTextContent(/predates helper settings/)
  })

  it('a refused save says why and reads the agent again', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => init?.method === 'PUT'
      ? Promise.resolve(new Response(JSON.stringify({ error: 'the agent did not answer' }), { status: 504 }))
      : reply([helper({})]))
    card()
    fireEvent.click(await screen.findByRole('switch', { name: /iOS network library/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('the agent did not answer'))
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, i]) => !(i as RequestInit | undefined)?.method).length).toBe(2))
  })
})
