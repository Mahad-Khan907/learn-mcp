import { DurableObject } from "cloudflare:workers";

export interface PoDraftItem {
  sku: string;
  qty: number;
}

export interface PoDraft {
  supplierId?: string;
  notes?: string;
  items: PoDraftItem[];
  updatedAt: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetInSeconds: number;
}

/**
 * Company + User scoped Durable Object (`org:<orgId>:user:<userId>`).
 * Stores strongly consistent multi-message Purchase Order drafts and sliding-window rate limits.
 */
export class UserState extends DurableObject {
  private async loadDraft(): Promise<PoDraft> {
    const stored = await this.ctx.storage.get<PoDraft>("po_draft");
    return stored || { items: [], updatedAt: new Date().toISOString() };
  }

  async addToPoDraft(sku: string, qty: number, supplierId?: string, notes?: string): Promise<PoDraft> {
    const draft = await this.loadDraft();
    const existing = draft.items.find((i) => i.sku === sku);
    if (existing) {
      existing.qty += qty;
    } else {
      draft.items.push({ sku, qty });
    }
    if (supplierId) draft.supplierId = supplierId;
    if (notes) draft.notes = notes;
    draft.updatedAt = new Date().toISOString();
    await this.ctx.storage.put("po_draft", draft);
    return draft;
  }

  async viewPoDraft(): Promise<PoDraft> {
    return this.loadDraft();
  }

  async clearPoDraft(): Promise<void> {
    await this.ctx.storage.delete("po_draft");
  }

  async checkAndRecordWriteRateLimit(limit = 20, windowMs = 60_000): Promise<RateLimitResult> {
    const now = Date.now();
    const stored = (await this.ctx.storage.get<number[]>("rate_limit_ts")) || [];
    const recent = stored.filter((ts) => now - ts < windowMs);
    if (recent.length >= limit) {
      const oldest = recent[0] ?? now;
      return {
        allowed: false,
        remaining: 0,
        resetInSeconds: Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000)),
      };
    }
    recent.push(now);
    await this.ctx.storage.put("rate_limit_ts", recent);
    return {
      allowed: true,
      remaining: Math.max(0, limit - recent.length),
      resetInSeconds: Math.ceil(windowMs / 1000),
    };
  }
}
