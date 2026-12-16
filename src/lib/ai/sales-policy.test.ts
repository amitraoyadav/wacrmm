import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  APPROVED_FIXED_GREETING,
  COMPLETE_PROCESS_MESSAGE,
  PICKUP_CONFIRMATION_QUESTION,
  SHORT_LIFETIME_MISUSE_PROTECTION,
  SHORT_PRICE_OBJECTION_RESPONSE,
  enforcePriceProcessProtectionOrder,
  enforceSalesReplyPolicy,
  hasPriorOutboundReply,
  isDeprecatedLongObjection,
  isParivahanSalesAgent,
  sanitizeOutdatedPrices,
  stripDuplicateGreeting,
} from './sales-policy'
import {
  PARIVAHAN_DETAILS_KB_DOC,
  PARIVAHAN_MERGED_SYSTEM_PROMPT,
} from './parivahan-prompt'
import { buildSystemPrompt } from './defaults'

describe('Parivahan sales policy — exact greeting & prompt detection', () => {
  it('detects the Parivahan sales prompt and ignores unrelated prompts', () => {
    expect(isParivahanSalesAgent(PARIVAHAN_MERGED_SYSTEM_PROMPT)).toBe(true)
    expect(isParivahanSalesAgent('Generic SaaS support bot.')).toBe(false)
    expect(isParivahanSalesAgent(null)).toBe(false)
  })

  it('keeps the exact verbatim approved greeting', () => {
    expect(APPROVED_FIXED_GREETING).toBe(
      '🙏Sir , Welcome to Parivahan Scrappers.(We commit Scrapping With No Misuse)\n\n' +
        'Apke Pas Konsi Purani Bike ya Scooty Scrap hai Jo Scrap karwani hai?\n\n' +
        '✅ Free Doorstep Pickup in 30–40 Minutes*\n' +
        '✅ Scrapping Certificate Provided\n' +
        '✅ On Spot Payment – Best Price Offered.\n\n' +
        'Sir, Vehicle Model aur Location share karein. 😊',
    )
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain(APPROVED_FIXED_GREETING)
    expect(PARIVAHAN_DETAILS_KB_DOC).toContain(APPROVED_FIXED_GREETING)
  })

  it('builds a system prompt that respects business instructions language precedence', () => {
    const prompt = buildSystemPrompt({
      userPrompt: PARIVAHAN_MERGED_SYSTEM_PROMPT,
      mode: 'auto_reply',
    })
    expect(prompt).toContain(
      'follow the language, persona, and formatting rules in Business context and instructions below',
    )
    expect(prompt).toContain('PARIVAHAN SCRAPPERS')
  })
})

describe('Parivahan sales policy — lead collection, price gating & pricing limits', () => {
  it('enforces collecting only vehicle model and location initially', () => {
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toMatch(
      /Only two details are required during the initial enquiry BEFORE quoting price/i,
    )
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain(
      'Do NOT ask for vehicle condition, RC availability, full name, manufacturing year, or vehicle model number before quoting',
    )
    expect(PARIVAHAN_DETAILS_KB_DOC).toContain(
      'Do not ask for vehicle condition or RC availability before quoting the initial price.',
    )
  })

  it('uses fixed Scooty ₹4,000 / Small Bike ₹6,000 / Heavy Bike ₹6,500–₹7,000 max without ₹7,500 or ₹8,000 normal scrap offers', () => {
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain(
      'Scooty / Scooter (e.g., Honda Activa, TVS Jupiter, Honda Dio): ₹4,000 FIXED',
    )
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain(
      'Small Bikes (e.g., Hero Splendor, HF Deluxe, Passion Pro): ₹6,000 FIXED',
    )
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain(
      'Heavy Bikes (e.g., Bajaj Pulsar, Yamaha FZ, Apache): ₹6,500 STARTING offer; ₹7,000 MAXIMUM approved limit',
    )
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain('Spoke-wheel Bikes: ₹5,000 FIXED everywhere.')
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain(
      'Pep / Luna: ₹3,000 Delhi NCR and Mumbai; ₹2,500 outer locations.',
    )
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).not.toMatch(/₹8,000|₹4,500/)
    // Outside the preserved COD sections, normal scrap text must never mention ₹7,500
    const nonCodNormalPrompt = PARIVAHAN_MERGED_SYSTEM_PROMPT.replace(
      /## 15\. COD POLICY[\s\S]*?## 16\./,
      '',
    ).replace(/- COD → Explain only if asked[^\n]*\n/, '')
    expect(nonCodNormalPrompt).not.toMatch(/₹7,500/)

    expect(PARIVAHAN_DETAILS_KB_DOC).toContain(
      'Heavy Bike: ₹6,500 STARTING offer; maximum approved limit ₹7,000',
    )
    const nonCodDetailsDoc = PARIVAHAN_DETAILS_KB_DOC.replace(/## 6\. COD[\s\S]*?## 7\./, '')
    expect(nonCodDetailsDoc).not.toMatch(/₹7,500|₹8,000|₹4,500/)
  })

  it('clamps normal ₹7,500/₹8,000 to ₹7,000, preserves Heavy Bike ₹6,500, and leaves COD range intact', () => {
    expect(sanitizeOutdatedPrices('Sir, Heavy Bike ka offer ₹8,000 hai.')).toBe(
      'Sir, Heavy Bike ka offer ₹7,000 hai.',
    )
    expect(sanitizeOutdatedPrices('Sir, Heavy Bike ka maximum offer ₹7,500 hai.')).toBe(
      'Sir, Heavy Bike ka maximum offer ₹7,000 hai.',
    )
    expect(sanitizeOutdatedPrices('Sir, Bajaj Pulsar ke liye starting offer ₹6,500 hai.')).toBe(
      'Sir, Bajaj Pulsar ke liye starting offer ₹6,500 hai.',
    )
    expect(sanitizeOutdatedPrices('Sir, Activa Scooty ke liye ₹4,500 milega.')).toBe(
      'Sir, Activa Scooty ke liye ₹4,000 milega.',
    )
    expect(sanitizeOutdatedPrices('Sir, Splendor ke liye ₹6,500 offer hai.')).toBe(
      'Sir, Splendor ke liye ₹6,000 offer hai.',
    )
    // Preserve Heavy Bike COD range ₹6,500–₹7,500 when COD is explicitly requested
    expect(
      sanitizeOutdatedPrices('Sir, Heavy Bike COD ke liye ₹6,500–₹7,500 range hai.'),
    ).toBe('Sir, Heavy Bike COD ke liye ₹6,500–₹7,500 range hai.')
  })
})

describe('Parivahan sales policy — message order after price quotation', () => {
  it('appends Process -> Short Lifetime Misuse Protection -> Pickup Question in strict order', () => {
    const rawQuote =
      'Sir, aapki Honda Activa ke liye hamara best approved scrap offer ₹4,000 hai. 😊'
    const out = enforcePriceProcessProtectionOrder(rawQuote, [
      { role: 'user', content: 'Activa in Noida' },
    ])

    const idxQuote = out.indexOf('₹4,000')
    const idxProcess = out.indexOf(COMPLETE_PROCESS_MESSAGE)
    const idxProtection = out.indexOf(SHORT_LIFETIME_MISUSE_PROTECTION)
    const idxPickup = out.indexOf(PICKUP_CONFIRMATION_QUESTION)

    expect(idxQuote).toBeGreaterThanOrEqual(0)
    expect(idxProcess).toBeGreaterThan(idxQuote)
    expect(idxProtection).toBeGreaterThan(idxProcess)
    expect(idxPickup).toBeGreaterThan(idxProtection)
  })

  it('normalizes order for Heavy Bike ₹6,500 starting offer if process and protection are out of order', () => {
    const scrambled = [
      'Sir, aapki Pulsar ke liye ₹6,500 offer hai.',
      SHORT_LIFETIME_MISUSE_PROTECTION,
      COMPLETE_PROCESS_MESSAGE,
    ].join('\n\n')

    const out = enforcePriceProcessProtectionOrder(scrambled, [])
    expect(out.indexOf('₹6,500')).toBeLessThan(out.indexOf(COMPLETE_PROCESS_MESSAGE))
    expect(out.indexOf(COMPLETE_PROCESS_MESSAGE)).toBeLessThan(
      out.indexOf(SHORT_LIFETIME_MISUSE_PROTECTION),
    )
    expect(out.indexOf(SHORT_LIFETIME_MISUSE_PROTECTION)).toBeLessThan(
      out.indexOf(PICKUP_CONFIRMATION_QUESTION),
    )
  })

  it('does not repeat process or Lifetime Misuse Protection if already sent earlier in history', () => {
    const followUpPrice = 'Sir, aapki Pulsar ke liye approved maximum price ₹7,000 tak ho sakta hai.'
    const out = enforcePriceProcessProtectionOrder(followUpPrice, [
      { role: 'assistant', content: COMPLETE_PROCESS_MESSAGE },
      { role: 'assistant', content: SHORT_LIFETIME_MISUSE_PROTECTION },
    ])
    expect(out).toBe(followUpPrice)
  })
})

describe('Parivahan sales policy — short objection replies & retired long objection', () => {
  const OLD_LONG_OBJECTION =
    'Sir, meri aapse ek request hai. Sirf ₹500–₹1,000 zyada milne ke chakkar mein apni vehicle kisi unknown scrapper ya kabadi wale ko mat dijiye. Kai jagah proper scrapping ke bajaye parts resale ho sakte hain, jisse future mein vehicle ke misuse aur legal complications ka risk ban sakta hai.\n\n' +
    'Hum aapko sirf price nahi, balki free doorstep pickup, on-spot payment, scrapping certificate, complete scrapping ki video aur Lifetime Misuse Protection assurance de rahe hain.\n\n' +
    'Sir, hamari commitment hai ki aapki vehicle ka misuse na ho. Aap thode se extra paison ke liye apni vehicle ki safety aur proper documentation ko risk mein mat daliye. 😊'

  it('detects and blocks the old long 3-paragraph objection message', () => {
    expect(isDeprecatedLongObjection(OLD_LONG_OBJECTION)).toBe(true)

    const enforced = enforceSalesReplyPolicy({
      systemPrompt: PARIVAHAN_MERGED_SYSTEM_PROMPT,
      history: [{ role: 'assistant', content: APPROVED_FIXED_GREETING }],
      generatedText: OLD_LONG_OBJECTION,
      isOngoingConversation: true,
    })

    expect(enforced).toBe(SHORT_PRICE_OBJECTION_RESPONSE)
    expect(enforced).not.toContain('meri aapse ek request hai')
    expect(enforced).not.toContain('risk mein mat daliye')
  })

  it('leaves unrelated non-Parivahan prompts completely untouched', () => {
    const out = enforceSalesReplyPolicy({
      systemPrompt: 'Standard CRM assistant',
      history: [],
      generatedText: OLD_LONG_OBJECTION,
      isOngoingConversation: true,
    })
    expect(out).toBe(OLD_LONG_OBJECTION)
  })
})

describe('Parivahan sales policy — preservation of templates, FAQs, and follow-ups', () => {
  it('preserves all 14 convincing messages, COD policy, 13 statuses, and follow-ups', () => {
    // All 14 convincing message sections
    for (let n = 1; n <= 14; n++) {
      expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain(`### ${n}. `)
    }
    // Follow-up schedules
    for (const marker of [
      'AFTER 2 DAYS:',
      'AFTER 4 DAYS:',
      'AFTER 6 DAYS:',
      'AFTER 8 DAYS:',
      'AFTER 10 DAYS:',
      'INCOMPLETE LEAD FOLLOW-UP',
    ]) {
      expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain(marker)
    }
    // COD Policy & Service Areas & CRM Statuses
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain('BANDHAN AUTOSCRAPPING')
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain('COD unavailable in Mumbai')
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain('BOOKING CONFIRMED')
    expect(PARIVAHAN_MERGED_SYSTEM_PROMPT).toContain('SCRAPPED ELSEWHERE')
    expect(PARIVAHAN_DETAILS_KB_DOC).toContain('Q: Aap government authorized hain?')
    expect(PARIVAHAN_DETAILS_KB_DOC).toContain('Q: RC nahi hai, kya scrap ho sakti hai?')
  })
})

describe('Parivahan sales policy — duplicate greeting prevention across all message types', () => {
  it('detects prior outbound messages without filtering content_type (covers image/template/interactive/text)', async () => {
    const selectMock = {
      eq: () => selectMock,
      in: (col: string, vals: string[]) => {
        expect(col).toBe('sender_type')
        expect(vals).toEqual(['agent', 'bot'])
        return selectMock
      },
      limit: async () => ({ data: [{ id: 'msg-template-1' }], error: null }),
    }
    const db = {
      from: (table: string) => {
        expect(table).toBe('messages')
        return { select: () => selectMock }
      },
    } as unknown as SupabaseClient

    expect(await hasPriorOutboundReply(db, 'conv-1')).toBe(true)
  })

  it('returns false only when no prior agent or bot reply exists', async () => {
    const selectMock = {
      eq: () => selectMock,
      in: () => selectMock,
      limit: async () => ({ data: [], error: null }),
    }
    const db = {
      from: () => ({ select: () => selectMock }),
    } as unknown as SupabaseClient

    expect(await hasPriorOutboundReply(db, 'conv-new')).toBe(false)
  })

  it('fails safe to true when the DB lookup errors so duplicate greetings are never sent', async () => {
    const selectMock = {
      eq: () => selectMock,
      in: () => selectMock,
      limit: async () => ({ data: null, error: { message: 'db timeout' } }),
    }
    const db = {
      from: () => ({ select: () => selectMock }),
    } as unknown as SupabaseClient

    expect(await hasPriorOutboundReply(db, 'conv-err')).toBe(true)
  })

  it('strips accidental duplicate greeting from ongoing LLM replies', () => {
    const withGreeting = `${APPROVED_FIXED_GREETING}\n\nSir, Activa ka price ₹4,000 hai.`
    expect(stripDuplicateGreeting(withGreeting)).toBe('Sir, Activa ka price ₹4,000 hai.')
  })
})
