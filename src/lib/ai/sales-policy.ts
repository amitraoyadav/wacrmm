import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'

/**
 * Exact approved greeting sent first to every new customer conversation.
 * Sent deterministically without LLM rewriting.
 */
export const APPROVED_FIXED_GREETING =
  '🙏Sir , Welcome to Parivahan Scrappers.(We commit Scrapping With No Misuse)\n\n' +
  'Apke Pas Konsi Purani Bike ya Scooty Scrap hai Jo Scrap karwani hai?\n\n' +
  '✅ Free Doorstep Pickup in 30–40 Minutes*\n' +
  '✅ Scrapping Certificate Provided\n' +
  '✅ On Spot Payment – Best Price Offered.\n\n' +
  'Sir, Vehicle Model aur Location share karein. 😊'

export const COMPLETE_PROCESS_MESSAGE =
  'Sir, hamara process bahut simple hai:\n\n' +
  '1. Bike/Scooty ki details aur RC share karein.\n' +
  '2. Hum aapko best price batayenge.\n' +
  '3. Price confirm hone par free doorstep pickup hoga.\n' +
  '4. Vehicle handover ke time complete payment & Certificate.\n' +
  '5. Complete scrapping ke baad next day Video Proof share kiya jayega.\n\n' +
  '🌐 Website:\n' +
  'https://parivahanscrappers.netlify.app/\n\n' +
  'Parivahan Scrappers – Easy, Fast & Hassle-Free!'

export const SHORT_LIFETIME_MISUSE_PROTECTION =
  'Sir, purani vehicle scrap karwate waqt future misuse ko lekar concern hona natural hai. ' +
  'Parivahan Scrappers ka focus proper vehicle handover documentation, factory yard mein complete scrapping aur Certificate + Video Proof provide karna hai — ' +
  'hum tyres samet koi bhi parts resale nahi karte, taaki aapko Lifetime Misuse Protection assurance aur transparent record mile.'

export const PICKUP_CONFIRMATION_QUESTION =
  'Sir, kya hum aaj isi price par aapki Bike/Scooty scrap karwa sakte hain? 😊'

export const SHORT_PRICE_OBJECTION_RESPONSE =
  'Sir, ₹500–₹1,000 ka difference dekhne se pehle ye zaroor dekhiye ki aapki vehicle ka proper scrapping hoga ya parts resale honge. ' +
  'Hum aapko certificate, video proof, free pickup, on-spot payment aur Lifetime Misuse Protection assurance ek saath de rahe hain. ' +
  'Hamari priority aapki vehicle ka safe aur documented scrapping hai.'

/**
 * Identify accounts running the Parivahan Scrappers sales prompt so
 * deterministic sales guardrails remain opt-in and backward-compatible
 * for all other accounts and existing unit tests.
 */
export function isParivahanSalesAgent(
  systemPrompt: string | null | undefined,
): boolean {
  if (!systemPrompt) return false
  const lower = systemPrompt.toLowerCase()
  return (
    lower.includes('parivahan scrappers') &&
    (lower.includes('fixed greeting message') ||
      lower.includes('scrapping with no misuse'))
  )
}

/**
 * Check whether any outbound business reply (agent or bot) already exists
 * in this conversation across ALL message content types (text, media,
 * templates, interactive), preventing duplicate greetings even when prior
 * outbound messages are non-text.
 *
 * Fails safe to `true` on DB error so a transient read failure never sends a
 * duplicate greeting.
 */
export async function hasPriorOutboundReply(
  db: SupabaseClient,
  conversationId: string,
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from('messages')
      .select('id')
      .eq('conversation_id', conversationId)
      .in('sender_type', ['agent', 'bot'])
      .limit(1)
    if (error) {
      console.error('[ai sales-policy] prior outbound check failed:', error)
      return true
    }
    return Array.isArray(data) && data.length > 0
  } catch (err) {
    console.error('[ai sales-policy] prior outbound check threw:', err)
    return true
  }
}

/**
 * Detect the retired 3-paragraph price objection message so it can never be
 * sent to a customer even if an LLM recalls it from earlier weights/context.
 */
export function isDeprecatedLongObjection(text: string): boolean {
  const lower = text.toLowerCase()
  const hasIntro =
    lower.includes('meri aapse ek request hai') &&
    (lower.includes('unknown scrapper') || lower.includes('kabadi wale'))
  const hasLongBody =
    lower.includes('parts resale ho sakte hain') &&
    lower.includes('legal complications ka risk ban sakta hai')
  const hasClosing = lower.includes(
    'safety aur proper documentation ko risk mein mat daliye',
  )
  return hasIntro || hasLongBody || hasClosing
}

/**
 * Enforce final approved normal scrap price caps while preserving COD policy:
 * - Scooty / Scooter: ₹4,000 FIXED (clamps outdated ₹4,500 → ₹4,000).
 * - Small Bike: ₹6,000 FIXED (clamps ₹6,500 → ₹6,000 when Small Bike context).
 * - Heavy Bike normal scrap: ₹6,500 STARTING, max ₹7,000 (clamps ₹7,500 / ₹8,000 → ₹7,000).
 * - Never modifies COD pricing (`₹6,500–₹7,500`) when COD / Bandhan is discussed.
 */
export function sanitizeOutdatedPrices(text: string): string {
  const isCodContext = /\bcod\b|certificate of deposit|bandhan/i.test(text)
  if (isCodContext) return text

  let result = text
    .replace(/(₹|rs\.?\s*)(?:7,?500|8,?000)\b/gi, '$17,000')
    .replace(/(₹|rs\.?\s*)4,?500\b/gi, '$14,000')

  const isSmallBikeOnly =
    /\b(?:splendor|hf\s*deluxe|passion\s*pro|small\s*bike|cd\s*deluxe|platina|ct\s*100)\b/i.test(
      result,
    ) &&
    !/\b(?:heavy\s*bike|pulsar|yamaha\s*fz|\bfz\b|apache|bullet|classic\s*350|royal\s*enfield|karizma|avenger|duke|r15)\b/i.test(
      result,
    )

  if (isSmallBikeOnly) {
    result = result.replace(/(₹|rs\.?\s*)6,?500\b/gi, '$16,000')
  }

  return result
}

/**
 * Remove any accidental greeting emitted by the LLM in an ongoing
 * conversation.
 */
export function stripDuplicateGreeting(text: string): string {
  const hasFixedGreeting =
    /welcome to parivahan scrappers/i.test(text) ||
    /apke pas konsi purani bike ya scooty scrap hai/i.test(text) ||
    /main parivahan scrappers se baat kar rahi hoon/i.test(text)

  if (!hasFixedGreeting) return text

  const withoutExact = text
    .replace(APPROVED_FIXED_GREETING, '')
    .replace(
      /🙏?\s*Sir\s*,?\s*Welcome to Parivahan Scrappers\.?\s*\([^)]*\)[\s\S]*?Vehicle Model aur Location share karein\.?\s*😊?/gi,
      '',
    )
    .replace(
      /Hello Sir!\s*Main Parivahan Scrappers se baat kar rahi hoon\.[\s\S]*?Bike ya Scooty\?/gi,
      '',
    )
    .trim()

  return (
    withoutExact ||
    'Sir, kripya bataiye aapki vehicle scrapping enquiry mein main kya madad kar sakta hoon? 😊'
  )
}

function hasProcessMessage(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('parivahanscrappers.netlify.app') ||
    lower.includes('process bahut simple hai')
  )
}

function hasLifetimeProtection(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('lifetime misuse protection') ||
    lower.includes('future misuse ko lekar concern hona natural hai')
  )
}

function hasPickupQuestion(text: string): boolean {
  const lower = text.toLowerCase()
  return (
    lower.includes('scrap karwa sakte hain') ||
    lower.includes('pickup proceed karein') ||
    lower.includes('date aur time')
  )
}

function isPriceQuoteReply(text: string): boolean {
  if (/\bcod\b|certificate of deposit|bandhan/i.test(text)) return false
  const hasRupeeOffer = /(?:₹|rs\.?)\s*(?:2,?500|3,?000|4,?000|5,?000|6,?000|6,?500|7,?000)\b/i.test(
    text,
  )
  if (!hasRupeeOffer) return false
  // Exclude objection-only replies that mention ₹500–₹1,000 without quoting a vehicle price.
  const isQuoteContext =
    /offer|quote|scrap|scooty|scooter|bike|activa|splendor|pulsar|luna|pep|spoke/i.test(
      text,
    )
  return isQuoteContext
}

function historyAlreadyIncludesProcessAndProtection(
  history: ChatMessage[],
): { hasProcess: boolean; hasProtection: boolean } {
  let hasProcess = false
  let hasProtection = false
  for (const msg of history) {
    if (msg.role !== 'assistant') continue
    if (hasProcessMessage(msg.content)) hasProcess = true
    if (hasLifetimeProtection(msg.content)) hasProtection = true
  }
  return { hasProcess, hasProtection }
}

/**
 * Ensure post-price replies follow the required order:
 *   Price Quotation -> Complete Process Message -> Short Lifetime Misuse Protection -> Pickup Confirmation Question
 * without repeating Process / Protection if already sent earlier in the thread.
 */
export function enforcePriceProcessProtectionOrder(
  text: string,
  history: ChatMessage[],
): string {
  if (!isPriceQuoteReply(text)) return text

  const prior = historyAlreadyIncludesProcessAndProtection(history)
  if (prior.hasProcess && prior.hasProtection) return text

  // Extract the price quote paragraph(s) before any partial process/protection/pickup blocks
  // so we can guarantee canonical section ordering.
  const cleanedLines: string[] = []
  const paragraphs = text.split(/\n{2,}/)
  for (const p of paragraphs) {
    const trimmed = p.trim()
    if (!trimmed) continue
    if (
      hasProcessMessage(trimmed) ||
      /^\d+\.\s*Bike\/Scooty ki details/i.test(trimmed) ||
      /^🌐\s*Website:/i.test(trimmed) ||
      /^Parivahan Scrappers\s*[–-]\s*Easy, Fast/i.test(trimmed) ||
      hasLifetimeProtection(trimmed) ||
      /^Sir,\s*kya hum aaj isi price par/i.test(trimmed)
    ) {
      continue
    }
    cleanedLines.push(trimmed)
  }

  const quotePart = cleanedLines.join('\n\n').trim() || text.trim()
  const sections: string[] = [quotePart]

  if (!prior.hasProcess) {
    sections.push(COMPLETE_PROCESS_MESSAGE)
  }
  if (!prior.hasProtection) {
    sections.push(SHORT_LIFETIME_MISUSE_PROTECTION)
  }
  if (!hasPickupQuestion(quotePart)) {
    sections.push(PICKUP_CONFIRMATION_QUESTION)
  }

  return sections.join('\n\n')
}

/**
 * Apply all Parivahan sales guardrails to a model-generated reply.
 * Returns `generatedText` untouched for non-Parivahan accounts.
 */
export function enforceSalesReplyPolicy(args: {
  systemPrompt: string | null | undefined
  history: ChatMessage[]
  generatedText: string
  isOngoingConversation: boolean
}): string {
  const { systemPrompt, history, generatedText, isOngoingConversation } = args
  if (!isParivahanSalesAgent(systemPrompt)) return generatedText

  let reply = generatedText.trim()
  if (!reply) return reply

  if (isOngoingConversation) {
    reply = stripDuplicateGreeting(reply)
  }

  if (isDeprecatedLongObjection(reply)) {
    reply = SHORT_PRICE_OBJECTION_RESPONSE
  }

  reply = sanitizeOutdatedPrices(reply)
  reply = enforcePriceProcessProtectionOrder(reply, history)

  return reply
}
