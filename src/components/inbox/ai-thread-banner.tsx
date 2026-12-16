"use client";

import { useState, useEffect, useCallback } from "react";
import { Sparkles, Hand, Undo2, Loader2, PauseCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useAuth } from "@/hooks/use-auth";
import {
  fetchAiThreadStatus,
  type AiThreadAccountStatus,
} from "@/lib/ai/account-status-cache";

interface AiThreadBannerProps {
  conversationId: string;
  /** `conversations.ai_autoreply_disabled` — bot paused on this thread. */
  disabled: boolean;
  /** `conversations.ai_handoff_summary` — note the bot left on handoff. */
  handoffSummary?: string | null;
  /** `conversations.ai_reply_count` — number of bot auto-replies sent on this thread. */
  aiReplyCount?: number | null;
  /** Current assignee; when a human owns the thread the bot won't run,
   *  so the "AI active" banner is suppressed. */
  assignedAgentId?: string | null;
  /** The acting agent — "Take over" assigns the thread to them. */
  currentUserId?: string | null;
  /** Called after a successful toggle so the parent can patch its local
   *  conversation state (the realtime UPDATE also arrives, but this keeps
   *  the banner instant). */
  onChange?: (patch: {
    ai_autoreply_disabled: boolean;
    ai_reply_count?: number;
    assigned_agent_id?: string | null;
  }) => void;
}

export type AiBannerState =
  | { kind: "hidden" }
  | { kind: "suppressed_by_automation" }
  | { kind: "paused"; handoffSummary: string | null }
  | { kind: "cap_reached"; count: number; max: number }
  | { kind: "active" };

/**
 * Pure UI state resolver matching `dispatchInboundToAiReply`'s live gates so the
 * banner never claims "AI assistant is replying automatically" when account
 * auto-reply is off, an active automation suppresses replies, the thread is
 * paused/handed off, or the per-conversation reply cap has been reached.
 */
export function resolveAiBannerState(args: {
  accountStatus: AiThreadAccountStatus | null;
  paused: boolean;
  handoffSummary?: string | null;
  assignedAgentId?: string | null;
  aiReplyCount?: number | null;
}): AiBannerState {
  const { accountStatus, paused, handoffSummary, assignedAgentId, aiReplyCount } = args;

  if (!accountStatus || !accountStatus.autoReplyOn) {
    return { kind: "hidden" };
  }

  if (paused) {
    return { kind: "paused", handoffSummary: handoffSummary ?? null };
  }

  if (assignedAgentId) {
    return { kind: "hidden" };
  }

  if (accountStatus.suppressedByAutomation) {
    return { kind: "suppressed_by_automation" };
  }

  const max = accountStatus.maxRepliesPerConversation;
  const count = aiReplyCount ?? 0;
  if (typeof max === "number" && max > 0 && count >= max) {
    return { kind: "cap_reached", count, max };
  }

  return { kind: "active" };
}

/**
 * Inbox banner that surfaces + controls the AI auto-reply bot per
 * conversation:
 *   - bot active here → "AI is replying automatically" + [Take over]
 *   - bot paused here → the handoff note (if any) + [Resume AI]
 *   - reply cap reached → limit notice + [Resume AI] (resets counter)
 *   - active immediate automation → paused-for-automation notice
 * Renders nothing when the account has no auto-reply configured, or when
 * the bot is active but a human already owns the thread (nothing to do).
 */
export function AiThreadBanner({
  conversationId,
  disabled,
  handoffSummary,
  aiReplyCount = 0,
  assignedAgentId,
  currentUserId,
  onChange,
}: AiThreadBannerProps) {
  const t = useTranslations("Inbox.aiBanner");
  const { accountId } = useAuth();
  const [accountStatus, setAccountStatus] =
    useState<AiThreadAccountStatus | null>(null);
  const [busy, setBusy] = useState(false);
  // Optimistic local mirrors so the banner flips instantly on click;
  // re-seed whenever the thread (or its server state via realtime) changes.
  const [paused, setPaused] = useState(disabled);
  const [replyCount, setReplyCount] = useState(aiReplyCount ?? 0);
  useEffect(() => setPaused(disabled), [conversationId, disabled]);
  useEffect(() => setReplyCount(aiReplyCount ?? 0), [conversationId, aiReplyCount]);

  useEffect(() => {
    if (!accountId) return;
    let alive = true;
    fetchAiThreadStatus(accountId).then((s) => alive && setAccountStatus(s));
    return () => {
      alive = false;
    };
  }, [accountId]);

  const toggle = useCallback(
    async (nextPaused: boolean) => {
      setBusy(true);
      try {
        const res = await fetch(`/api/ai/autoreply/${conversationId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // "Take over" also assigns the thread to the acting agent.
          body: JSON.stringify({ paused: nextPaused, assign_to_me: nextPaused }),
        });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          toast.error(j?.error ?? t("updateError"));
          return;
        }
        setPaused(nextPaused);
        if (!nextPaused) setReplyCount(0);
        onChange?.({
          ai_autoreply_disabled: nextPaused,
          ...(!nextPaused ? { ai_reply_count: 0 } : {}),
          // Take over assigns to the acting agent; resume releases any
          // assignment on the server. The realtime UPDATE reconciles
          // the exact value either way.
          ...(nextPaused
            ? currentUserId
              ? { assigned_agent_id: currentUserId }
              : {}
            : { assigned_agent_id: null }),
        });
        toast.success(nextPaused ? t("tookOver") : t("resumed"));
      } catch {
        toast.error(t("networkError"));
      } finally {
        setBusy(false);
      }
    },
    [conversationId, currentUserId, onChange, t],
  );

  const state = resolveAiBannerState({
    accountStatus,
    paused,
    handoffSummary,
    assignedAgentId,
    aiReplyCount: replyCount,
  });

  if (state.kind === "hidden") return null;

  if (state.kind === "paused") {
    return (
      <Banner tone="muted">
        <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground">{t("pausedTitle")}</p>
          {state.handoffSummary && (
            <p className="truncate text-muted-foreground" title={state.handoffSummary}>
              {state.handoffSummary}
            </p>
          )}
        </div>
        <BannerButton onClick={() => toggle(false)} busy={busy} icon={Undo2}>
          {t("resume")}
        </BannerButton>
      </Banner>
    );
  }

  if (state.kind === "cap_reached") {
    return (
      <Banner tone="muted">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <PauseCircle className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">
            {t("capReachedTitle", { count: state.count, max: state.max })}
          </span>
        </div>
        <BannerButton onClick={() => toggle(false)} busy={busy} icon={Undo2}>
          {t("resume")}
        </BannerButton>
      </Banner>
    );
  }

  if (state.kind === "suppressed_by_automation") {
    return (
      <Banner tone="muted">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <PauseCircle className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">
            {t("suppressedTitle")}
          </span>
        </div>
      </Banner>
    );
  }

  // Active on this thread.
  return (
    <Banner tone="primary">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <Sparkles className="h-3.5 w-3.5 flex-shrink-0 text-primary" />
        <span className="truncate font-medium text-foreground">
          {t("activeText")}
        </span>
      </div>
      <BannerButton onClick={() => toggle(true)} busy={busy} icon={Hand}>
        {t("takeOver")}
      </BannerButton>
    </Banner>
  );
}

function Banner({
  tone,
  children,
}: {
  tone: "primary" | "muted";
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-3 border-b px-3 py-2 text-xs sm:px-4",
        tone === "primary"
          ? "border-primary/20 bg-primary/5"
          : "border-border bg-muted/40",
      )}
    >
      {children}
    </div>
  );
}

function BannerButton({
  onClick,
  busy,
  icon: Icon,
  children,
}: {
  onClick: () => void;
  busy: boolean;
  icon: typeof Hand;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-60"
    >
      {busy ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <Icon className="h-3 w-3" />
      )}
      {children}
    </button>
  );
}
