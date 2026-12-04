import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  createTenantEnvelope,
  withTenantDb,
  type TenantContext,
  type TenantEnvelope,
  type TenantEnv,
} from "./tenant";

export interface SalesReportParams {
  envelope: TenantEnvelope;
  year: number;
}

export interface ReportApprovalPayload {
  approverUserId: string;
  approved: boolean;
  note?: string;
}

export interface WorkflowEnv extends TenantEnv {
  SALES_REPORT_WORKFLOW?: Workflow<SalesReportParams>;
}

interface OrderLineRow {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  product_id: string;
  product_name: string;
  line_total: string;
}

interface ComputedSalesSummary {
  year: number;
  total_orders: number;
  gross_revenue: string;
  by_month: Array<{ month: string; order_count: number; revenue: string }>;
  by_product: Array<{ product_id: string; product_name: string; revenue: string }>;
  by_customer: Array<{ customer_id: string; customer_name: string; revenue: string }>;
}

const PAGE_SIZE = 50;

function envelopeToTenant(envelope: TenantEnvelope): TenantContext {
  return {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: "member",
    tier: "shared",
    orgName: envelope.orgId,
    userName: envelope.userId,
    email: "",
    dbBinding: "DATABASE_URL",
  };
}

/**
 * Durable Cloudflare Workflow for generating, saving, and publishing annual sales reports.
 * Every step is named and idempotent so crashes, retries, and redeploys resume safely.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<WorkflowEnv, SalesReportParams> {
  async run(event: WorkflowEvent<SalesReportParams>, step: WorkflowStep): Promise<{
    run_id: string;
    status: string;
    refusal_reason?: string;
  }> {
    const { envelope, year } = event.payload;
    const runId = event.instanceId;
    const tenant = envelopeToTenant(envelope);

    // Step 1: Read a year of orders from Neon in deterministic pages (read-only & idempotent).
    const orderLines = await step.do(
      "read-orders-in-pages",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        return await withTenantDb(this.env, tenant, async (sql) => {
          const allLines: OrderLineRow[] = [];
          let offset = 0;

          while (true) {
            const page = (await sql`
              SELECT o.order_id,
                     TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
                     c.customer_id,
                     c.name AS customer_name,
                     p.product_id,
                     p.name AS product_name,
                     oi.line_total::TEXT AS line_total
              FROM orders o
              JOIN customers c ON o.customer_id = c.customer_id AND o.org_id = c.org_id
              JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              JOIN products p ON oi.product_id = p.product_id AND oi.org_id = p.org_id
              WHERE o.org_id = ${envelope.orgId}
                AND EXTRACT(YEAR FROM o.order_date)::INT = ${year}
              ORDER BY o.order_date ASC, o.order_id ASC, oi.line_number ASC
              LIMIT ${PAGE_SIZE} OFFSET ${offset};
            `) as OrderLineRow[];

            allLines.push(...page);
            if (page.length < PAGE_SIZE) break;
            offset += PAGE_SIZE;
          }

          return allLines;
        });
      }
    );

    // Step 2: Pure computation of totals by month, product, and customer (idempotent).
    const summary = await step.do("compute-sales-totals", async (): Promise<ComputedSalesSummary> => {
      const orderIds = new Set<string>();
      const monthMap = new Map<string, { orders: Set<string>; rev: number }>();
      const prodMap = new Map<string, { name: string; rev: number }>();
      const custMap = new Map<string, { name: string; rev: number }>();
      let gross = 0;

      for (const row of orderLines) {
        const rev = parseFloat(row.line_total || "0");
        gross += rev;
        orderIds.add(row.order_id);

        const month = row.order_date.slice(0, 7);
        const mEntry = monthMap.get(month) || { orders: new Set<string>(), rev: 0 };
        mEntry.orders.add(row.order_id);
        mEntry.rev += rev;
        monthMap.set(month, mEntry);

        const pEntry = prodMap.get(row.product_id) || { name: row.product_name, rev: 0 };
        pEntry.rev += rev;
        prodMap.set(row.product_id, pEntry);

        const cEntry = custMap.get(row.customer_id) || { name: row.customer_name, rev: 0 };
        cEntry.rev += rev;
        custMap.set(row.customer_id, cEntry);
      }

      return {
        year,
        total_orders: orderIds.size,
        gross_revenue: gross.toFixed(2),
        by_month: [...monthMap.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([month, v]) => ({ month, order_count: v.orders.size, revenue: v.rev.toFixed(2) })),
        by_product: [...prodMap.entries()]
          .sort(([, a], [, b]) => b.rev - a.rev)
          .map(([product_id, v]) => ({ product_id, product_name: v.name, revenue: v.rev.toFixed(2) })),
        by_customer: [...custMap.entries()]
          .sort(([, a], [, b]) => b.rev - a.rev)
          .map(([customer_id, v]) => ({ customer_id, customer_name: v.name, revenue: v.rev.toFixed(2) })),
      };
    });

    // Step 3: Idempotent upsert keyed by (org_id, run_id) into Neon `reports` table.
    await step.do(
      "save-pending-report",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        await withTenantDb(this.env, tenant, async (sql) => {
          await sql`
            INSERT INTO reports (
              org_id, run_id, user_id, status, current_step, year, total_orders, gross_revenue, summary_json
            )
            VALUES (
              ${envelope.orgId}, ${runId}, ${envelope.userId}, 'awaiting_approval', 'awaiting_approval',
              ${year}, ${summary.total_orders}, ${summary.gross_revenue}::NUMERIC, ${JSON.stringify(summary)}::JSONB
            )
            ON CONFLICT (org_id, run_id) DO UPDATE SET
              status = 'awaiting_approval',
              current_step = 'awaiting_approval',
              total_orders = EXCLUDED.total_orders,
              gross_revenue = EXCLUDED.gross_revenue,
              summary_json = EXCLUDED.summary_json,
              updated_at = NOW();
          `;
        });
      }
    );

    // Step 4: Pause with zero CPU while waiting for manager approval via approve_report.
    let approvalPayload: ReportApprovalPayload;
    try {
      const approvalEvent = await step.waitForEvent<ReportApprovalPayload>("await-manager-approval", {
        type: "report-approval",
        timeout: "48 hours",
      });
      approvalPayload = approvalEvent.payload;
    } catch {
      await step.do("mark-approval-timed-out", async () => {
        await withTenantDb(this.env, tenant, async (sql) => {
          await sql`
            UPDATE reports
            SET status = 'failed',
                current_step = 'approval_timed_out',
                error_message = 'Approval timed out after 48 hours.',
                updated_at = NOW()
            WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
          `;
        });
      });
      return { run_id: runId, status: "failed", refusal_reason: "Approval timed out after 48 hours." };
    }

    // Step 5: Re-check runtime authority in D1 right before publishing!
    return await step.do("verify-authority-and-publish", async () => {
      if (!approvalPayload.approved) {
        const reason = approvalPayload.note || "Report was rejected by company admin.";
        await withTenantDb(this.env, tenant, async (sql) => {
          await sql`
            UPDATE reports
            SET status = 'refused',
                current_step = 'refused',
                refusal_reason = ${reason},
                updated_at = NOW()
            WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
          `;
        });
        return { run_id: runId, status: "refused", refusal_reason: reason };
      }

      const approverRow = await this.env.DB.prepare(
        `SELECT role FROM member WHERE userId = ? AND organizationId = ?`
      )
        .bind(approvalPayload.approverUserId, envelope.orgId)
        .first<{ role: string }>();

      const starterRow = await this.env.DB.prepare(
        `SELECT role FROM member WHERE userId = ? AND organizationId = ?`
      )
        .bind(envelope.userId, envelope.orgId)
        .first<{ role: string }>();

      if (!approverRow || approverRow.role !== "admin") {
        const reason = `Approver ${approvalPayload.approverUserId} is no longer an admin of ${envelope.orgId}.`;
        await withTenantDb(this.env, tenant, async (sql) => {
          await sql`
            UPDATE reports
            SET status = 'refused',
                current_step = 'refused',
                refusal_reason = ${reason},
                updated_at = NOW()
            WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
          `;
        });
        return { run_id: runId, status: "refused", refusal_reason: reason };
      }

      if (!starterRow) {
        const reason = `Report starter ${envelope.userId} is no longer a member of ${envelope.orgId}.`;
        await withTenantDb(this.env, tenant, async (sql) => {
          await sql`
            UPDATE reports
            SET status = 'refused',
                current_step = 'refused',
                refusal_reason = ${reason},
                updated_at = NOW()
            WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
          `;
        });
        return { run_id: runId, status: "refused", refusal_reason: reason };
      }

      await withTenantDb(this.env, tenant, async (sql) => {
        await sql`
          UPDATE reports
          SET status = 'published',
              current_step = 'published',
              approved_by = ${approvalPayload.approverUserId},
              published_at = COALESCE(published_at, NOW()),
              updated_at = NOW()
          WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
        `;
      });

      return { run_id: runId, status: "published" };
    });
  }
}

export async function startSalesReportWorkflow(env: WorkflowEnv, tenant: TenantContext, year: number) {
  if (!env.SALES_REPORT_WORKFLOW) {
    throw new Error("SALES_REPORT_WORKFLOW binding is not configured.");
  }

  const runId = `rpt_${crypto.randomUUID().slice(0, 12)}`;
  const envelope = createTenantEnvelope(tenant, runId);

  await withTenantDb(env, tenant, async (sql) => {
    await sql`
      INSERT INTO reports (org_id, run_id, user_id, status, current_step, year)
      VALUES (${tenant.orgId}, ${runId}, ${tenant.userId}, 'running', 'queued', ${year})
      ON CONFLICT (org_id, run_id) DO NOTHING;
    `;
  });

  await env.SALES_REPORT_WORKFLOW.create({
    id: runId,
    params: { envelope, year },
  });

  return {
    run_id: runId,
    company: tenant.orgName,
    year,
    status: "running",
    current_step: "queued",
    message: `Sales report workflow started for ${year}. Check progress with get_report_status.`,
  };
}

export async function getSalesReportStatus(env: WorkflowEnv, tenant: TenantContext, runId: string) {
  const report = await withTenantDb(env, tenant, async (sql) => {
    const rows = (await sql`
      SELECT run_id, user_id, status, current_step, year, total_orders, gross_revenue::TEXT AS gross_revenue,
             summary_json, approved_by, refusal_reason, error_message, published_at, created_at, updated_at
      FROM reports
      WHERE org_id = ${tenant.orgId} AND run_id = ${runId};
    `) as Array<{
      run_id: string;
      user_id: string;
      status: string;
      current_step: string;
      year: number;
      total_orders: number;
      gross_revenue: string;
      summary_json: ComputedSalesSummary;
      approved_by: string | null;
      refusal_reason: string | null;
      error_message: string | null;
      published_at: string | null;
      created_at: string;
      updated_at: string;
    }>;
    return rows[0] || null;
  });

  if (!report) return null;

  let workflowState: string | undefined;
  if (env.SALES_REPORT_WORKFLOW) {
    try {
      const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
      const st = await instance.status();
      workflowState = st.status;
    } catch {}
  }

  return {
    run_id: report.run_id,
    company: tenant.orgName,
    year: report.year,
    status: report.status,
    current_step: report.current_step,
    ...(workflowState ? { workflow_runtime_status: workflowState } : {}),
    ...(report.approved_by ? { approved_by: report.approved_by } : {}),
    ...(report.published_at ? { published_at: report.published_at } : {}),
    ...(report.refusal_reason ? { refusal_reason: report.refusal_reason } : {}),
    ...(report.error_message ? { error_message: report.error_message } : {}),
    ...(report.status === "awaiting_approval" || report.status === "published"
      ? { summary: report.summary_json }
      : {}),
  };
}

export async function approveSalesReport(
  env: WorkflowEnv,
  tenant: TenantContext,
  runId: string,
  approved = true,
  note?: string
): Promise<{ ok: true; run_id: string; message: string } | { ok: false; error: string }> {
  if (tenant.role !== "admin") {
    return {
      ok: false,
      error: "403 Forbidden: Only company admins can approve or reject sales reports.",
    };
  }

  if (!env.SALES_REPORT_WORKFLOW) {
    return { ok: false, error: "SALES_REPORT_WORKFLOW binding is not configured." };
  }

  const existing = await withTenantDb(env, tenant, async (sql) => {
    const rows = (await sql`
      SELECT run_id, status FROM reports WHERE org_id = ${tenant.orgId} AND run_id = ${runId};
    `) as Array<{ run_id: string; status: string }>;
    return rows[0] || null;
  });

  if (!existing) {
    return {
      ok: false,
      error: `404/403: Report run "${runId}" was not found for ${tenant.orgName}.`,
    };
  }

  const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
  await instance.sendEvent({
    type: "report-approval",
    payload: {
      approverUserId: tenant.userId,
      approved,
      note,
    },
  });

  return {
    ok: true,
    run_id: runId,
    message: approved
      ? `Approval event sent for report ${runId}. Check get_report_status shortly to confirm publication.`
      : `Rejection event sent for report ${runId}.`,
  };
}
