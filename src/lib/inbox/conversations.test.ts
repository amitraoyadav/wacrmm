import { describe, it, expect } from "vitest";
import {
  matchesContactFilters,
  normalizeConversation,
  resolveDefaultInboxChannel,
  sortConversationsByRecent,
} from "./conversations";
import type { Conversation, WhatsAppChannelSummary } from "@/types";

function makeConversation(
  contact: Partial<Conversation["contact"]> | null,
): Conversation {
  return {
    id: "c1",
    user_id: "u1",
    contact_id: "ct1",
    status: "open",
    unread_count: 0,
    created_at: "",
    updated_at: "",
    contact: contact
      ? {
          id: "ct1",
          user_id: "u1",
          account_id: "a1",
          phone: "123",
          created_at: "",
          updated_at: "",
          ...contact,
        }
      : undefined,
  };
}

const tag = (id: string, name = id) => ({
  id,
  user_id: "u1",
  name,
  color: "#fff",
  created_at: "",
});

describe("matchesContactFilters", () => {
  it("matches everything when no filters are set", () => {
    const conv = makeConversation({ company: "Acme", tags: [tag("t1")] });
    expect(matchesContactFilters(conv, { tagIds: [], company: null })).toBe(
      true,
    );
    expect(makeConversation(null)).toBeDefined();
    expect(
      matchesContactFilters(makeConversation(null), {
        tagIds: [],
        company: null,
      }),
    ).toBe(true);
  });

  it("uses OR logic across tags", () => {
    const conv = makeConversation({ tags: [tag("t1"), tag("t2")] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t2", "t9"], company: null }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: ["t9"], company: null }),
    ).toBe(false);
  });

  it("excludes conversations whose contact has no tags when a tag filter is active", () => {
    const conv = makeConversation({ tags: [] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: null }),
    ).toBe(false);
    expect(
      matchesContactFilters(makeConversation(null), {
        tagIds: ["t1"],
        company: null,
      }),
    ).toBe(false);
  });

  it("matches company exactly, trimming whitespace", () => {
    const conv = makeConversation({ company: "  Acme  " });
    expect(
      matchesContactFilters(conv, { tagIds: [], company: "Acme" }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: [], company: "Other" }),
    ).toBe(false);
  });

  it("requires both tag and company to match when both are set (AND across facets)", () => {
    const conv = makeConversation({ company: "Acme", tags: [tag("t1")] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: "Acme" }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: "Other" }),
    ).toBe(false);
    expect(
      matchesContactFilters(conv, { tagIds: ["tX"], company: "Acme" }),
    ).toBe(false);
  });
});

describe("normalizeConversation", () => {
  it("flattens embedded contact_tags into contact.tags", () => {
    const raw = {
      id: "c1",
      user_id: "u1",
      contact_id: "ct1",
      status: "open" as const,
      unread_count: 0,
      created_at: "",
      updated_at: "",
      contact: {
        id: "ct1",
        user_id: "u1",
        account_id: "a1",
        phone: "123",
        created_at: "",
        updated_at: "",
        contact_tags: [{ tags: tag("t1", "VIP") }, { tags: null }],
      },
    };
    const normalized = normalizeConversation(raw);
    expect(normalized.contact?.tags).toEqual([tag("t1", "VIP")]);
    // The raw join key is dropped from the flattened contact.
    expect(
      (normalized.contact as unknown as Record<string, unknown>).contact_tags,
    ).toBeUndefined();
  });

  it("passes through a conversation with no contact", () => {
    const raw = {
      id: "c1",
      user_id: "u1",
      contact_id: "ct1",
      status: "open" as const,
      unread_count: 0,
      created_at: "",
      updated_at: "",
      contact: null,
    };
    // A contactless row passes through untouched (consumers use `?.`).
    expect(normalizeConversation(raw).contact).toBeNull();
  });
});

describe("sortConversationsByRecent", () => {
  it("moves threads with newer last_message_at to the top without mutating input", () => {
    const older = {
      ...makeConversation(null),
      id: "old",
      last_message_at: "2026-12-01T12:07:41Z",
    };
    const middle = {
      ...makeConversation(null),
      id: "mid",
      last_message_at: "2026-12-03T10:00:00Z",
    };
    const newest = {
      ...makeConversation(null),
      id: "old",
      last_message_at: "2026-12-06T18:00:00Z",
    };

    const sorted = sortConversationsByRecent([middle, newest]);
    expect(sorted.map((c) => c.last_message_at)).toEqual([
      "2026-12-06T18:00:00Z",
      "2026-12-03T10:00:00Z",
    ]);
    expect(older.id).toBe("old");
  });
});

describe("resolveDefaultInboxChannel", () => {
  const legacy = {
    id: "cfg-legacy",
    account_id: "a1",
    source: "legacy_config",
    label: "Primary WhatsApp Config",
    phone_number_id: "1280528115153999",
    status: "connected",
    is_primary: true,
    mirror_inbound_media: true,
    environment_label: "test",
    onboarding_mode: "manual",
    is_coexistence: false,
    coexistence_status: "none",
    smb_state_sync_status: "not_started",
    history_sync_status: "not_started",
    has_access_token: true,
    has_verify_token: true,
  } as WhatsAppChannelSummary;

  const kanika = {
    ...legacy,
    id: "ch-kanika",
    source: "channel",
    label: "Kanika",
    display_phone_number: "+91 81422 34703",
    verified_name: "kanika",
    is_primary: false,
    environment_label: "production",
  } as WhatsAppChannelSummary;

  it("prefers a connected dedicated channel over legacy_config for unpinned conversations", () => {
    const chosen = resolveDefaultInboxChannel([legacy, kanika], null);
    expect(chosen?.id).toBe("ch-kanika");
  });

  it("prefers the primary dedicated channel when multiple dedicated channels exist", () => {
    const primaryProd = { ...kanika, id: "ch-primary", is_primary: true };
    const secondary = { ...kanika, id: "ch-sec", is_primary: false };
    expect(
      resolveDefaultInboxChannel([legacy, secondary, primaryProd], null)?.id,
    ).toBe("ch-primary");
  });

  it("honors conversation whatsapp_channel_id when pinned", () => {
    expect(
      resolveDefaultInboxChannel([legacy, kanika], "ch-kanika")?.id,
    ).toBe("ch-kanika");
  });
});
