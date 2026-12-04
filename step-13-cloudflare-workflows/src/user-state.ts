import { DurableObject } from "cloudflare:workers";

export interface DraftOrderItem {
  product_id: string;
  quantity: number;
}

export interface DraftOrder {
  customer_id?: string;
  items: DraftOrderItem[];
  updatedAt: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export const RATE_LIMIT_MAX_WRITES = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Per-user, per-tenant Durable Object (`org:<orgId>:user:<userId>`).
 * Holds strongly consistent short-lived state:
 *   1. A multi-call draft order (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`).
 *   2. An exact per-user write-tool rate limit (20 calls / minute).
 *   3. A 24-hour alarm that cleans up stale drafts untouched for a day.
 */
export class UserState extends DurableObject {
  async checkRateLimit(now: number = Date.now()): Promise<RateLimitResult> {
    const stored = (await this.ctx.storage.get<number[]>("rate_limit_timestamps")) || [];
    const recent = stored.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);

    if (recent.length >= RATE_LIMIT_MAX_WRITES) {
      const oldest = recent[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
      return {
        allowed: false,
        limit: RATE_LIMIT_MAX_WRITES,
        remaining: 0,
        retryAfterSeconds,
      };
    }

    recent.push(now);
    await this.ctx.storage.put("rate_limit_timestamps", recent);
    return {
      allowed: true,
      limit: RATE_LIMIT_MAX_WRITES,
      remaining: RATE_LIMIT_MAX_WRITES - recent.length,
      retryAfterSeconds: 0,
    };
  }

  async addToDraft(input: {
    customer_id?: string;
    product_id: string;
    quantity: number;
    now?: number;
  }): Promise<DraftOrder> {
    const now = input.now ?? Date.now();
    const draft = (await this.ctx.storage.get<DraftOrder>("draft")) || {
      items: [],
      updatedAt: now,
    };

    if (input.customer_id) {
      draft.customer_id = input.customer_id;
    }

    const existing = draft.items.find((i) => i.product_id === input.product_id);
    if (existing) {
      existing.quantity += input.quantity;
    } else {
      draft.items.push({ product_id: input.product_id, quantity: input.quantity });
    }
    draft.updatedAt = now;

    await this.ctx.storage.put("draft", draft);
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return draft;
  }

  async viewDraft(): Promise<DraftOrder | null> {
    const draft = await this.ctx.storage.get<DraftOrder>("draft");
    if (!draft || (draft.items.length === 0 && !draft.customer_id)) {
      return null;
    }
    return draft;
  }

  async clearDraft(): Promise<void> {
    await this.ctx.storage.delete("draft");
    if (typeof this.ctx.storage.deleteAlarm === "function") {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<DraftOrder>("draft");
    if (!draft) return;

    const elapsed = Date.now() - draft.updatedAt;
    if (elapsed >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete("draft");
    } else {
      await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
    }
  }
}
