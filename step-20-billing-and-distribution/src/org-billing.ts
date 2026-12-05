import { DurableObject } from "cloudflare:workers";

export interface MonthlyUsageRecord {
  month: string;
  toolCalls: number;
  reportRuns: number;
}

export class OrgBilling extends DurableObject {
  private opQueue: Promise<unknown> = Promise.resolve();

  private currentMonth(): string {
    return new Date().toISOString().slice(0, 7);
  }

  async getUsage(month?: string): Promise<MonthlyUsageRecord> {
    const targetMonth = month || this.currentMonth();
    const key = `usage:${targetMonth}`;
    const stored = await this.ctx.storage.get<MonthlyUsageRecord>(key);
    return stored || { month: targetMonth, toolCalls: 0, reportRuns: 0 };
  }

  /**
   * Atomically check and increment monthly company usage inside this company-scoped DO (org:<orgId>).
   * Serialized queue + single-threaded DO execution guarantees 20 concurrent calls cannot exceed the plan limit.
   */
  async checkAndConsume(
    kind: "tool_call" | "report_run",
    limit: number,
    month?: string
  ): Promise<{ allowed: boolean; usage: MonthlyUsageRecord; remaining: number }> {
    const run = this.opQueue.then(async () => {
      const targetMonth = month || this.currentMonth();
      const key = `usage:${targetMonth}`;
      const current = (await this.ctx.storage.get<MonthlyUsageRecord>(key)) || {
        month: targetMonth,
        toolCalls: 0,
        reportRuns: 0,
      };

      const used = kind === "report_run" ? current.reportRuns : current.toolCalls;
      if (used >= limit) {
        return { allowed: false, usage: current, remaining: 0 };
      }

      const updated: MonthlyUsageRecord = {
        month: targetMonth,
        toolCalls: kind === "tool_call" ? current.toolCalls + 1 : current.toolCalls,
        reportRuns: kind === "report_run" ? current.reportRuns + 1 : current.reportRuns,
      };
      await this.ctx.storage.put(key, updated);
      const nextUsed = kind === "report_run" ? updated.reportRuns : updated.toolCalls;
      return {
        allowed: true,
        usage: updated,
        remaining: Math.max(0, limit - nextUsed),
      };
    });
    this.opQueue = run.catch(() => undefined);
    return run;
  }
}
