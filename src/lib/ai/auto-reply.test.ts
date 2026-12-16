import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as Record<string, unknown>[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    updates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
    priorOutbound: [] as { id: string }[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'messages') {
        let senderInFilter: string[] | null = null
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: (_col: string, vals: string[]) => {
            senderInFilter = vals
            return chain
          },
          order: () => chain,
          limit: () =>
            Promise.resolve({
              data: senderInFilter ? h.state.priorOutbound : h.state.latestInbound,
              error: null,
            }),
        }
        return chain
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = { ...h.state.updatePayload, ...payload }
          const record = { payload, isNull: [] as string[] }
          h.state.updates.push(record)
          const result = Promise.resolve({ error: null })
          const filter = Object.assign(result, {
            is: (column: string) => {
              record.isNull.push(column)
              return result
            },
          })
          return { eq: () => filter }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.updatePayload = null
  h.state.updates = []
  h.state.rpcCalls = []
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.state.priorOutbound = []
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the slot claim is refused after a human takeover', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('leaves the reply to the newer run when another inbound arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies when the triggering inbound is still the latest', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      { channelId: undefined, conversationId: 'conv-1' },
    )
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    })
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0]
    const llmOrder = h.generateReply.mock.invocationCallOrder[0]
    expect(typingOrder).toBeLessThan(llmOrder)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('forwards inbound channelId to both typing indicator and engineSendText', async () => {
    await dispatchInboundToAiReply({ ...ARGS, channelId: 'ch-prod-2' })
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      { channelId: 'ch-prod-2', conversationId: 'conv-1' },
    )
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        channelId: 'ch-prod-2',
      }),
    )
  })

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS
    void _omit
    await dispatchInboundToAiReply(legacyArgs)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    })
  })

  it('assigns the handoff agent only while the thread is still unassigned', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    const pause = h.state.updates.find((u) => 'ai_autoreply_disabled' in u.payload)
    const assign = h.state.updates.find((u) => 'assigned_agent_id' in u.payload)
    expect(pause?.payload).not.toHaveProperty('assigned_agent_id')
    expect(pause?.isNull).toEqual([])
    expect(assign?.payload).toEqual({ assigned_agent_id: 'agent-7' })
    expect(assign?.isNull).toEqual(['assigned_agent_id'])
  })
})

import {
  APPROVED_FIXED_GREETING,
  COMPLETE_PROCESS_MESSAGE,
  PICKUP_CONFIRMATION_QUESTION,
  SHORT_LIFETIME_MISUSE_PROTECTION,
  SHORT_PRICE_OBJECTION_RESPONSE,
} from './sales-policy'
import { PARIVAHAN_MERGED_SYSTEM_PROMPT } from './parivahan-prompt'

describe('dispatchInboundToAiReply — Parivahan sales policy integration', () => {
  it('sends ONLY the exact approved greeting on the first inbound message without calling the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ systemPrompt: PARIVAHAN_MERGED_SYSTEM_PROMPT }),
    )
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Honda Activa in Noida' },
    ])
    h.state.priorOutbound = []

    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: APPROVED_FIXED_GREETING,
        aiGenerated: true,
      }),
    )
  })

  it('does not repeat greeting when a prior non-text outbound message exists and remembers turn-1 model+location', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ systemPrompt: PARIVAHAN_MERGED_SYSTEM_PROMPT }),
    )
    h.state.priorOutbound = [{ id: 'prior-template-or-image-msg' }]
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Honda Activa in Noida' },
      { role: 'assistant', content: APPROVED_FIXED_GREETING },
      { role: 'user', content: 'Price batao' },
    ])
    h.generateReply.mockResolvedValue({
      text: 'Sir, aapki Honda Activa ke liye hamara best approved scrap offer ₹4,000 hai. 😊',
      handoff: false,
    })

    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).toHaveBeenCalledTimes(1)
    const sentText = h.engineSendText.mock.calls[0][0].text as string
    expect(sentText).not.toContain('Welcome to Parivahan Scrappers')
    expect(sentText).toContain('₹4,000')
    expect(sentText).toContain(COMPLETE_PROCESS_MESSAGE)
    expect(sentText).toContain(SHORT_LIFETIME_MISUSE_PROTECTION)
    expect(sentText).toContain(PICKUP_CONFIRMATION_QUESTION)
    expect(sentText.indexOf(COMPLETE_PROCESS_MESSAGE)).toBeLessThan(
      sentText.indexOf(SHORT_LIFETIME_MISUSE_PROTECTION),
    )
    expect(sentText.indexOf(SHORT_LIFETIME_MISUSE_PROTECTION)).toBeLessThan(
      sentText.indexOf(PICKUP_CONFIRMATION_QUESTION),
    )
  })

  it('blocks the old long objection message in live auto-reply and sends the short response instead', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ systemPrompt: PARIVAHAN_MERGED_SYSTEM_PROMPT }),
    )
    h.state.priorOutbound = [{ id: 'prior-bot-msg' }]
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Kabadi wala ₹5,000 de raha hai' },
    ])
    h.generateReply.mockResolvedValue({
      text: 'Sir, meri aapse ek request hai. Sirf ₹500–₹1,000 zyada milne ke chakkar mein apni vehicle kisi unknown scrapper ya kabadi wale ko mat dijiye.',
      handoff: false,
    })

    await dispatchInboundToAiReply(ARGS)

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: SHORT_PRICE_OBJECTION_RESPONSE,
      }),
    )
  })
})

describe('dispatchInboundToAiReply — phase 4 regressions (cap 20, automations, media context, skip logs)', () => {
  it('continues replying beyond 2 messages up to limit 20 and stops cleanly at 20 with structured log', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ autoReplyMaxPerConversation: 20 }),
    )
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 2,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)

    h.engineSendText.mockClear()
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 19,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)

    h.engineSendText.mockClear()
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 20,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith(
      '[ai auto-reply] skipped',
      expect.objectContaining({
        reason: 'reply_cap_reached',
        aiReplyCount: 20,
        maxReplies: 20,
      }),
    )
    info.mockRestore()
  })

  it('does NOT suppress AI replies when an active new_message_received automation is a delayed follow-up (wait first)', async () => {
    h.state.autoResponders = [
      {
        id: '3419854e-42e9-462b-9afd-32c980042be3',
        trigger_type: 'new_message_received',
        automation_steps: [
          { id: 'step-wait', position: 0, step_type: 'wait' },
          { id: 'step-send', position: 1, step_type: 'send_message' },
        ],
      },
    ]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still suppresses duplicate AI replies when an active automation sends an immediate customer response', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    h.state.autoResponders = [
      {
        id: 'auto-immediate-1',
        trigger_type: 'new_message_received',
        automation_steps: [
          { id: 'step-send', position: 0, step_type: 'send_message' },
        ],
      },
    ]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith(
      '[ai auto-reply] skipped',
      expect.objectContaining({
        reason: 'suppressed_by_automation',
        automationIds: ['auto-immediate-1'],
      }),
    )
    info.mockRestore()
  })

  it('evaluates keyword_match immediate responders against inboundMessageText', async () => {
    h.state.autoResponders = [
      {
        id: 'auto-kw-1',
        trigger_type: 'keyword_match',
        trigger_config: { keywords: ['menu'], match_type: 'contains' },
        automation_steps: [{ id: 's1', position: 0, step_type: 'send_message' }],
      },
    ]

    await dispatchInboundToAiReply({ ...ARGS, inboundMessageText: 'Activa Noida' })
    expect(h.engineSendText).toHaveBeenCalledTimes(1)

    h.engineSendText.mockClear()
    await dispatchInboundToAiReply({ ...ARGS, inboundMessageText: 'menu' })
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('includes media-awareness guidance in the system prompt so image placeholders do not trigger false handoff', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({ systemPrompt: PARIVAHAN_MERGED_SYSTEM_PROMPT, autoReplyMaxPerConversation: 20 }),
    )
    h.state.priorOutbound = [{ id: 'prior-greeting' }]
    h.buildConversationContext.mockResolvedValue([
      { role: 'assistant', content: APPROVED_FIXED_GREETING },
      { role: 'user', content: '[Customer sent an image — image content is not available to inspect]' },
      { role: 'user', content: 'Honda Activa Noida' },
    ])
    h.generateReply.mockResolvedValue({
      text: 'Sir, aapki Honda Activa ke liye hamara best approved scrap offer ₹4,000 hai. 😊',
      handoff: false,
    })

    await dispatchInboundToAiReply({ ...ARGS, channelId: '733ee302-1bc2-4d24-bb17-0c94a80a51d7' })

    const passedPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(passedPrompt).toContain('media placeholder')
    expect(h.state.updatePayload?.ai_autoreply_disabled).not.toBe(true)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: '733ee302-1bc2-4d24-bb17-0c94a80a51d7',
      }),
    )
  })
})
