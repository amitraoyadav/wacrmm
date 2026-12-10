import type {
  Conversation,
  Contact,
  Tag,
  WhatsAppChannelSummary,
} from "@/types";

/**
 * Conversation select that embeds the contact plus its tags, so the Inbox
 * can filter conversations by contact tag without a second round-trip.
 * `contact_tags(tags(*))` returns the join rows; {@link normalizeConversation}
 * flattens them onto `contact.tags`.
 */
export const CONVERSATION_SELECT =
  "*, contact:contacts(*, contact_tags(tags(*)))";

/** Raw shape returned by {@link CONVERSATION_SELECT} before flattening. */
type RawContact = Contact & { contact_tags?: { tags: Tag | null }[] };
type RawConversation = Omit<Conversation, "contact"> & {
  contact?: RawContact | null;
};

/**
 * Flatten the embedded `contact_tags(tags(*))` join into `contact.tags`.
 * Safe to call on rows fetched with {@link CONVERSATION_SELECT}; a row with
 * no contact (e.g. a freshly-inserted conversation) passes through untouched.
 */
export function normalizeConversation(raw: RawConversation): Conversation {
  const rawContact = raw.contact;
  if (!rawContact) return raw as Conversation;

  const { contact_tags, ...contact } = rawContact;
  return {
    ...raw,
    contact: {
      ...contact,
      tags: (contact_tags ?? [])
        .map((ct) => ct.tags)
        .filter((t): t is Tag => t != null),
    },
  };
}

export function normalizeConversations(
  rows: RawConversation[],
): Conversation[] {
  return rows.map(normalizeConversation);
}

export interface ContactFilters {
  /** Tag ids; a conversation matches if its contact has ANY of them (OR). */
  tagIds: string[];
  /** Exact company match, or null for no company filter. */
  company: string | null;
}

/**
 * Whether a conversation passes the contact-based Inbox filters (issue #272).
 * Empty `tagIds` and null `company` are no-ops, so the default (no filters)
 * always matches. Tags use OR logic, consistent with Broadcast audiences.
 */
export function matchesContactFilters(
  conversation: Conversation,
  { tagIds, company }: ContactFilters,
): boolean {
  if (tagIds.length > 0) {
    const contactTagIds = conversation.contact?.tags ?? [];
    if (!contactTagIds.some((t) => tagIds.includes(t.id))) return false;
  }

  if (company !== null && conversation.contact?.company?.trim() !== company) {
    return false;
  }

  return true;
}

/**
 * Sort conversations with the most recently active thread first.
 * Falls back to `created_at` when `last_message_at` is absent.
 */
export function sortConversationsByRecent(
  conversations: Conversation[],
): Conversation[] {
  return [...conversations].sort((a, b) => {
    const aMs = Date.parse(a.last_message_at || a.created_at || "") || 0;
    const bMs = Date.parse(b.last_message_at || b.created_at || "") || 0;
    return bMs - aMs;
  });
}

/**
 * Pick the channel the Inbox should display / reply through for a thread:
 * pinned channel first, otherwise primary/connected dedicated channel before
 * legacy `whatsapp_config`.
 */
export function resolveDefaultInboxChannel(
  channels: WhatsAppChannelSummary[],
  conversationChannelId?: string | null,
): WhatsAppChannelSummary | null {
  if (conversationChannelId) {
    const pinned = channels.find((c) => c.id === conversationChannelId);
    if (pinned) return pinned;
  }

  const connectedChannels = channels.filter(
    (c) => c.source === "channel" && c.status === "connected",
  );
  const primary =
    connectedChannels.find((c) => c.is_primary) ?? connectedChannels[0] ?? null;
  if (primary) return primary;

  return channels.find((c) => c.source === "legacy_config") ?? null;
}
