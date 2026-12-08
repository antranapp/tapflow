import http from 'http'
import { randomUUID } from 'crypto'
import { WebSocket } from 'ws'
import { hasCapability } from '@tapflowio/agent-core'
import type { AgentHelpersRequest, AgentHelpersResponse } from '@tapflowio/protocol'
import { requireRole } from '../middleware/auth.js'
import { json, readJson } from '../router.js'

/** How long an admin's request waits for the agent. The agent answers from a local file, so this is generous. */
export const AGENT_HELPERS_TIMEOUT_MS = 10_000

/** The agent socket an admin's request goes to: the one that registered last for this identity and platform. */
export interface HelperAgentTarget {
  ws: WebSocket
  capabilities: readonly string[] | undefined
}

interface Pending {
  ws: WebSocket
  resolve: (r: AgentHelpersResponse) => void
  reject: (e: HelperRequestError) => void
  timer: ReturnType<typeof setTimeout>
  onClose: () => void
}

export class HelperRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

/**
 * The admin settings for an agent's optional host helpers (the iOS network library, the audio tap).
 *
 * **The agent holds the policy, not the relay.** It is a file in the agent's account on its Mac, read when the agent
 * starts; the relay only carries one request to one registered socket and one reply back. A reply is taken only from
 * the socket the request went to, so another agent cannot answer for it, and nothing here is kept after the reply.
 */
export class AgentHelperBroker {
  private readonly pending = new Map<string, Pending>()

  /** `send` is the relay's own `sendTo`, so the request goes out through the one typed door every relay message uses. */
  constructor(
    private readonly send: (ws: WebSocket, msg: AgentHelpersRequest) => void,
    private readonly timeoutMs = AGENT_HELPERS_TIMEOUT_MS,
  ) {}

  request(target: HelperAgentTarget, set?: Record<string, boolean>): Promise<AgentHelpersResponse> {
    const { ws } = target
    if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new HelperRequestError(409, 'agent is not connected'))
    if (!hasCapability(target.capabilities, 'helper-policy')) {
      return Promise.reject(new HelperRequestError(409, 'this agent predates helper settings; update tapflow on that Mac'))
    }
    const requestId = randomUUID()
    return new Promise<AgentHelpersResponse>((resolve, reject) => {
      const settle = () => {
        clearTimeout(entry.timer)
        ws.off('close', entry.onClose)
        this.pending.delete(requestId)
      }
      const entry: Pending = {
        ws,
        resolve: (r) => { settle(); resolve(r) },
        reject: (e) => { settle(); reject(e) },
        timer: setTimeout(() => entry.reject(new HelperRequestError(504, 'the agent did not answer')), this.timeoutMs),
        onClose: () => entry.reject(new HelperRequestError(502, 'the agent disconnected before answering')),
      }
      this.pending.set(requestId, entry)
      ws.once('close', entry.onClose)
      const msg: AgentHelpersRequest = { type: 'agent:helpers:request', requestId, ...(set ? { set } : {}) }
      this.send(ws, msg)
    })
  }

  /** An `agent:helpers:response` from an agent socket. Dropped unless it answers a request sent to that socket. */
  accept(ws: WebSocket, msg: AgentHelpersResponse): void {
    const entry = this.pending.get(msg.requestId)
    if (!entry || entry.ws !== ws) return
    entry.resolve(msg)
  }

  /** Relay shutdown: nothing is left waiting on a socket that will not answer. */
  stop(): void {
    for (const entry of [...this.pending.values()]) entry.reject(new HelperRequestError(503, 'relay is stopping'))
  }
}

/**
 * `GET` and `PUT /api/v1/agents/:agentKey/:platform/helpers`, Admin only. `PUT` takes `{ helpers: { <id>: boolean } }`
 * and saves it for the agent's next start; the reply is the agent's own view, saved and running, so the page never
 * shows a value the agent did not report.
 */
export function agentHelpersHandler(
  broker: AgentHelperBroker,
  find: (agentKey: string, platform: string) => HelperAgentTarget | undefined,
  method: 'GET' | 'PUT',
) {
  return async (req: http.IncomingMessage, res: http.ServerResponse, params: Record<string, string>): Promise<void> => {
    if (!requireRole(req, res, ['Admin'])) return
    let set: Record<string, boolean> | undefined
    if (method === 'PUT') {
      const body = await readJson<{ helpers?: unknown }>(req)
      const helpers = body.helpers
      if (typeof helpers !== 'object' || helpers === null || Array.isArray(helpers)
        || Object.keys(helpers).length === 0 || Object.keys(helpers).length > 32
        || Object.values(helpers).some((v) => typeof v !== 'boolean')) {
        json(res, 400, { error: 'helpers must map each helper id to true or false' })
        return
      }
      set = helpers as Record<string, boolean>
    }
    const target = find(decodeURIComponent(params['agentKey'] ?? ''), decodeURIComponent(params['platform'] ?? ''))
    if (!target) { json(res, 404, { error: 'no such agent is connected' }); return }
    try {
      const reply = await broker.request(target, set)
      // A refused save (an unknown helper id, a file the agent could not write) is the agent's answer, not ours.
      json(res, reply.error !== undefined && set ? 422 : 200, { scope: reply.scope, helpers: reply.helpers, ...(reply.error !== undefined ? { error: reply.error } : {}) })
    } catch (e) {
      if (e instanceof HelperRequestError) json(res, e.status, { error: e.message })
      else throw e
    }
  }
}

/** One registered agent whose helper settings an Admin can open. `agentKey` is the key the two routes above take. */
export interface HelperAgentSummary { agentKey: string; agentName: string; platform: string }

/**
 * `GET /api/v1/agents/helpers`, Admin only: every connected agent that has helper settings, devices or not. The
 * device list cannot stand in for it, because it is built from devices, and an agent with none (an Android agent
 * waiting for an AVD, an iOS agent whose `--device` filter matches nothing) is exactly one an Admin may need to reach.
 */
export function agentHelperTargetsHandler(list: () => HelperAgentSummary[]) {
  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    if (!requireRole(req, res, ['Admin'])) return
    json(res, 200, { agents: list() })
  }
}
