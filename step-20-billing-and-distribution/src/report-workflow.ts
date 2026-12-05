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
  months?: number;
}

export interface TaskInputPayload {
  userId: string;
  orgId: string;
  confirm: boolean;
  note?: string;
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

export interface ComputedSalesSummary {
  year: number;
  months: number;
  total_orders: number;
  gross_revenue: string;
  by_month: Array<{ month: string; order_count: number; revenue: string }>;
  by_product: Array<{ product_id: string; product_name: string; revenue: string }>;
  by_customer: Array<{ customer_id: string; customer_name: string; revenue: string }>;
}

export type McpTaskState = "working" | "input_required" | "completed" | "failed" | "cancelled";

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

export function mapReportToTaskStatus(dbStatus: string): McpTaskState {
  switch (dbStatus) {
    case "input_required":
      return "input_required";
    case "published":
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "refused":
      return "failed";
    default:
      return "working";
  }
}

/**
 * Durable Cloudflare Workflow for generating, confirming (>12 months), saving,
 * and publishing sales reports. Exposed via both MCP Tasks (`tasks/*`) and fallback tools.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<WorkflowEnv, SalesReportParams> {
  async run(event: WorkflowEvent<SalesReportParams>, step: WorkflowStep): Promise<{
    run_id: string;
    status: string;
    refusal_reason?: string;
  }> {
    const { envelope, year, months = 12 } = event.payload;
    const runId = event.instanceId;
    const tenant = envelopeToTenant(envelope);

    // Step 0: If report covers > 12 months, pause in `input_required` for user confirmation via `tasks/update`.
    if (months > 12) {
      const elicitation = {
        message: `This report spans ${months} months (>12 months) ending in ${year} and may scan a large volume of orders. Confirm to continue.`,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: { type: "boolean", description: "Set true to confirm running the multi-year report" },
          },
          required: ["confirm"],
        },
      };

      await step.do("request-large-report-confirmation", async () => {
        await withTenantDb(this.env, tenant, async (sql) => {
          await sql`
            UPDATE reports
            SET status = 'input_required',
                current_step = 'input_required',
                progress = 10,
                status_message = ${elicitation.message},
                elicitation_json = ${JSON.stringify(elicitation)}::JSONB,
                updated_at = NOW()
            WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
          `;
        });
      });

      let inputPayload: TaskInputPayload;
      try {
        const inputEvent = await step.waitForEvent<TaskInputPayload>("await-large-report-confirmation", {
          type: "task-input-confirmation",
          timeout: "24 hours",
        });
        inputPayload = inputEvent.payload;
      } catch {
        await step.do("mark-input-timed-out", async () => {
          await withTenantDb(this.env, tenant, async (sql) => {
            await sql`
              UPDATE reports
              SET status = 'cancelled',
                  current_step = 'cancelled',
                  status_message = 'Confirmation timed out after 24 hours.',
                  cancelled_at = NOW(),
                  updated_at = NOW()
              WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
            `;
          });
        });
        return { run_id: runId, status: "cancelled", refusal_reason: "Confirmation timed out." };
      }

      const confirmed = await step.do("verify-input-confirmation", async () => {
        if (inputPayload.orgId !== envelope.orgId || inputPayload.userId !== envelope.userId) {
          return { ok: false, reason: "Input update did not come from the task's starter user and company." };
        }
        const starterRow = await this.env.DB.prepare(
          `SELECT role FROM member WHERE userId = ? AND organizationId = ?`
        )
          .bind(envelope.userId, envelope.orgId)
          .first<{ role: string }>();

        if (!starterRow) {
          return { ok: false, reason: `User ${envelope.userId} was removed from ${envelope.orgId} while waiting.` };
        }
        if (!inputPayload.confirm) {
          return { ok: false, reason: inputPayload.note || "User declined to run the multi-year report." };
        }
        return { ok: true };
      });

      if (!confirmed.ok) {
        await step.do("cancel-after-input-check", async () => {
          await withTenantDb(this.env, tenant, async (sql) => {
            await sql`
              UPDATE reports
              SET status = 'cancelled',
                  current_step = 'cancelled',
                  status_message = ${confirmed.reason || "Task cancelled."},
                  refusal_reason = ${confirmed.reason || "Task cancelled."},
                  cancelled_at = NOW(),
                  updated_at = NOW()
              WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
            `;
          });
        });
        return { run_id: runId, status: "cancelled", refusal_reason: confirmed.reason };
      }
    }

    // Step 1: Read orders from Neon in deterministic pages (25% progress).
    const orderLinesResult = await step.do(
      "read-orders-in-pages",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        return await withTenantDb(this.env, tenant, async (sql) => {
          const subRows = (await sql`
            SELECT status FROM company_subscriptions WHERE org_id = ${envelope.orgId} LIMIT 1;
          `) as Array<{ status?: string }>;
          if (subRows[0]?.status === "cancelled") {
            await sql`
              UPDATE reports
              SET status = 'cancelled',
                  current_step = 'cancelled',
                  status_message = 'Stopped: company subscription was cancelled.',
                  updated_at = NOW()
              WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
            `;
            return { cancelled: true as const, lines: [] as OrderLineRow[] };
          }

          await sql`
            UPDATE reports
            SET status = 'running',
                current_step = 'reading_orders',
                progress = 25,
                status_message = ${`Reading ${months}-month order pages ending ${year}...`},
                elicitation_json = NULL,
                updated_at = NOW()
            WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
          `;

          const startYear = year - Math.max(0, Math.ceil(months / 12) - 1);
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
                AND EXTRACT(YEAR FROM o.order_date)::INT BETWEEN ${startYear} AND ${year}
              ORDER BY o.order_date ASC, o.order_id ASC, oi.line_number ASC
              LIMIT ${PAGE_SIZE} OFFSET ${offset};
            `) as OrderLineRow[];

            allLines.push(...page);
            if (page.length < PAGE_SIZE) break;
            offset += PAGE_SIZE;
          }

          return { cancelled: false as const, lines: allLines };
        });
      }
    );

    if (orderLinesResult.cancelled) {
      return { run_id: runId, status: "cancelled", refusal_reason: "subscription_cancelled" };
    }
    const orderLines = orderLinesResult.lines;

    // Step 2: Compute totals by month, product, and customer (55% progress).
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
        months,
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

    // Step 3: Idempotent upsert keyed by (org_id, run_id) (80% progress).
    await step.do(
      "save-pending-report",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async () => {
        await withTenantDb(this.env, tenant, async (sql) => {
          await sql`
            INSERT INTO reports (
              org_id, run_id, user_id, status, current_step, year, months, progress,
              status_message, total_orders, gross_revenue, summary_json
            )
            VALUES (
              ${envelope.orgId}, ${runId}, ${envelope.userId}, 'awaiting_approval', 'awaiting_approval',
              ${year}, ${months}, 80,
              'Report computed and awaiting admin approval.',
              ${summary.total_orders}, ${summary.gross_revenue}::NUMERIC, ${JSON.stringify(summary)}::JSONB
            )
            ON CONFLICT (org_id, run_id) DO UPDATE SET
              status = 'awaiting_approval',
              current_step = 'awaiting_approval',
              progress = 80,
              status_message = 'Report computed and awaiting admin approval.',
              total_orders = EXCLUDED.total_orders,
              gross_revenue = EXCLUDED.gross_revenue,
              summary_json = EXCLUDED.summary_json,
              updated_at = NOW();
          `;
        });
      }
    );

    // Step 4: Wait for manager approval event.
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
                status_message = 'Approval timed out after 48 hours.',
                error_message = 'Approval timed out after 48 hours.',
                updated_at = NOW()
            WHERE org_id = ${envelope.orgId} AND run_id = ${runId};
          `;
        });
      });
      return { run_id: runId, status: "failed", refusal_reason: "Approval timed out after 48 hours." };
    }

    // Step 5: Re-check runtime authority in D1 right before publishing (100% progress).
    return await step.do("verify-authority-and-publish", async () => {
      if (!approvalPayload.approved) {
        const reason = approvalPayload.note || "Report was rejected by company admin.";
        await withTenantDb(this.env, tenant, async (sql) => {
          await sql`
            UPDATE reports
            SET status = 'refused',
                current_step = 'refused',
                status_message = ${reason},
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
                status_message = ${reason},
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
                status_message = ${reason},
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
              progress = 100,
              status_message = 'Sales report approved and published.',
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

export async function startSalesReportWorkflow(
  env: WorkflowEnv,
  tenant: TenantContext,
  year: number,
  months = 12
) {
  if (!env.SALES_REPORT_WORKFLOW) {
    throw new Error("SALES_REPORT_WORKFLOW binding is not configured.");
  }

  const runId = `rpt_${crypto.randomUUID().slice(0, 12)}`;
  const envelope = createTenantEnvelope(tenant, runId);

  await withTenantDb(env, tenant, async (sql) => {
    await sql`
      INSERT INTO reports (org_id, run_id, user_id, status, current_step, year, months, progress, status_message)
      VALUES (${tenant.orgId}, ${runId}, ${tenant.userId}, 'running', 'queued', ${year}, ${months}, 5, 'Workflow queued.')
      ON CONFLICT (org_id, run_id) DO NOTHING;
    `;
  });

  await env.SALES_REPORT_WORKFLOW.create({
    id: runId,
    params: { envelope, year, months },
  });

  return {
    taskId: runId,
    run_id: runId,
    company: tenant.orgName,
    year,
    months,
    status: "running",
    current_step: "queued",
    progress: 5,
    statusMessage: `Sales report task started for ${months} month(s) ending ${year}.`,
  };
}

export async function getSalesReportStatus(env: WorkflowEnv, tenant: TenantContext, runId: string) {
  const report = await withTenantDb(env, tenant, async (sql) => {
    const rows = (await sql`
      SELECT run_id, user_id, status, current_step, year, months, progress, status_message,
             total_orders, gross_revenue::TEXT AS gross_revenue, summary_json, elicitation_json,
             approved_by, refusal_reason, error_message, published_at, cancelled_at
      FROM reports
      WHERE org_id = ${tenant.orgId} AND run_id = ${runId};
    `) as Array<{
      run_id: string;
      user_id: string;
      status: string;
      current_step: string;
      year: number;
      months: number;
      progress: number;
      status_message: string | null;
      total_orders: number;
      gross_revenue: string;
      summary_json: ComputedSalesSummary;
      elicitation_json: Record<string, unknown> | null;
      approved_by: string | null;
      refusal_reason: string | null;
      error_message: string | null;
      published_at: string | null;
      cancelled_at: string | null;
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
    taskId: report.run_id,
    run_id: report.run_id,
    user_id: report.user_id,
    company: tenant.orgName,
    year: report.year,
    months: report.months,
    status: report.status,
    taskStatus: mapReportToTaskStatus(report.status),
    current_step: report.current_step,
    progress: report.progress,
    ...(report.status_message ? { statusMessage: report.status_message } : {}),
    ...(report.elicitation_json ? { elicitation: report.elicitation_json } : {}),
    ...(workflowState ? { workflow_runtime_status: workflowState } : {}),
    ...(report.approved_by ? { approved_by: report.approved_by } : {}),
    ...(report.published_at ? { published_at: report.published_at } : {}),
    ...(report.cancelled_at ? { cancelled_at: report.cancelled_at } : {}),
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
    return { ok: false, error: "403 Forbidden: Only company admins can approve or reject sales reports." };
  }
  if (!env.SALES_REPORT_WORKFLOW) {
    return { ok: false, error: "SALES_REPORT_WORKFLOW binding is not configured." };
  }

  const existing = await withTenantDb(env, tenant, async (sql) => {
    const rows = (await sql`SELECT run_id FROM reports WHERE org_id = ${tenant.orgId} AND run_id = ${runId};`) as Array<{
      run_id: string;
    }>;
    return rows[0] || null;
  });

  if (!existing) {
    return { ok: false, error: `Not found: Report run "${runId}" does not exist.` };
  }

  const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
  await instance.sendEvent({
    type: "report-approval",
    payload: { approverUserId: tenant.userId, approved, note },
  });

  return {
    ok: true,
    run_id: runId,
    message: approved
      ? `Approval event sent for report ${runId}. Check get_report_status or tasks/get shortly.`
      : `Rejection event sent for report ${runId}.`,
  };
}

export async function cancelTaskForTenant(
  env: WorkflowEnv,
  tenant: TenantContext,
  taskId: string,
  reason = "Cancelled by user."
): Promise<{ ok: true; taskId: string; status: "cancelled" } | { ok: false; error: string }> {
  const existing = await withTenantDb(env, tenant, async (sql) => {
    const rows = (await sql`SELECT run_id FROM reports WHERE org_id = ${tenant.orgId} AND run_id = ${taskId};`) as Array<{
      run_id: string;
    }>;
    return rows[0] || null;
  });

  // Same not-found error for foreign or missing tasks so existence is never leaked
  if (!existing) {
    return { ok: false, error: `Task "${taskId}" not found.` };
  }

  if (env.SALES_REPORT_WORKFLOW) {
    try {
      const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
      if (typeof (instance as { terminate?: () => Promise<void> }).terminate === "function") {
        await (instance as { terminate: () => Promise<void> }).terminate();
      }
    } catch {}
  }

  await withTenantDb(env, tenant, async (sql) => {
    await sql`
      UPDATE reports
      SET status = 'cancelled',
          current_step = 'cancelled',
          status_message = ${reason},
          refusal_reason = ${reason},
          cancelled_at = COALESCE(cancelled_at, NOW()),
          updated_at = NOW()
      WHERE org_id = ${tenant.orgId} AND run_id = ${taskId};
    `;
  });

  return { ok: true, taskId, status: "cancelled" };
}

export async function updateTaskInputForTenant(
  env: WorkflowEnv,
  tenant: TenantContext,
  taskId: string,
  input: { confirm?: boolean; note?: string }
): Promise<{ ok: true; taskId: string; status: McpTaskState; message: string } | { ok: false; error: string }> {
  const report = await getSalesReportStatus(env, tenant, taskId);
  if (!report || report.user_id !== tenant.userId) {
    return { ok: false, error: `Task "${taskId}" not found.` };
  }

  // Re-check live D1 membership when the answer arrives
  const memberRow = await env.DB.prepare(
    `SELECT role FROM member WHERE userId = ? AND organizationId = ?`
  )
    .bind(tenant.userId, tenant.orgId)
    .first<{ role: string }>();

  if (!memberRow) {
    const reason = `User ${tenant.userId} was removed from ${tenant.orgId} while the task waited in input_required.`;
    await cancelTaskForTenant(env, tenant, taskId, reason);
    return { ok: true, taskId, status: "cancelled", message: reason };
  }

  if (!env.SALES_REPORT_WORKFLOW) {
    return { ok: false, error: "SALES_REPORT_WORKFLOW binding is not configured." };
  }

  const confirm = input.confirm !== false;
  const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
  await instance.sendEvent({
    type: "task-input-confirmation",
    payload: {
      userId: tenant.userId,
      orgId: tenant.orgId,
      confirm,
      note: input.note,
    },
  });

  return {
    ok: true,
    taskId,
    status: confirm ? "working" : "cancelled",
    message: confirm ? `Confirmation delivered for task ${taskId}.` : `Task ${taskId} declined and cancelled.`,
  };
}

/**
 * Handle standard MCP Tasks extension JSON-RPC methods (`tasks/get`, `tasks/cancel`, `tasks/update`, `tasks/list`).
 * Returns null for non-task methods so `createMcpHandler` handles normal tools/resources/prompts.
 */
export async function handleTasksExtensionRpc(
  body: { id?: unknown; method?: string; params?: Record<string, unknown> },
  env: WorkflowEnv,
  tenant: TenantContext,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  const method = body?.method;
  if (!method || !method.startsWith("tasks/")) return null;

  const jsonRpc = (resultOrErr: { result?: unknown; error?: { code: number; message: string } }) =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? null,
        ...resultOrErr,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  const taskId = String(body.params?.taskId || "");

  if (method === "tasks/get") {
    if (!taskId) return jsonRpc({ error: { code: -32602, message: "taskId is required" } });
    const status = await getSalesReportStatus(env, tenant, taskId);
    if (!status) {
      return jsonRpc({ error: { code: -32004, message: `Task "${taskId}" not found.` } });
    }
    return jsonRpc({
      result: {
        task: {
          taskId: status.taskId,
          status: status.taskStatus,
          statusMessage: status.statusMessage || status.current_step,
          progress: status.progress,
          ...(status.elicitation ? { elicitation: status.elicitation } : {}),
          ...(status.summary ? { result: status.summary } : {}),
        },
      },
    });
  }

  if (method === "tasks/cancel") {
    if (!taskId) return jsonRpc({ error: { code: -32602, message: "taskId is required" } });
    const res = await cancelTaskForTenant(env, tenant, taskId);
    if (!res.ok) {
      return jsonRpc({ error: { code: -32004, message: res.error } });
    }
    return jsonRpc({ result: { task: { taskId: res.taskId, status: res.status } } });
  }

  if (method === "tasks/update") {
    if (!taskId) return jsonRpc({ error: { code: -32602, message: "taskId is required" } });
    const input = (body.params?.input as { confirm?: boolean; note?: string } | undefined) || {};
    const res = await updateTaskInputForTenant(env, tenant, taskId, input);
    if (!res.ok) {
      return jsonRpc({ error: { code: -32004, message: res.error } });
    }
    return jsonRpc({
      result: {
        task: { taskId: res.taskId, status: res.status, statusMessage: res.message },
      },
    });
  }

  if (method === "tasks/list") {
    const tasks = await withTenantDb(env, tenant, async (sql) => {
      const rows = (await sql`
        SELECT run_id, status, current_step, progress, status_message
        FROM reports
        WHERE org_id = ${tenant.orgId}
        ORDER BY created_at DESC
        LIMIT 20;
      `) as Array<{ run_id: string; status: string; current_step: string; progress: number; status_message: string | null }>;
      return rows.map((r) => ({
        taskId: r.run_id,
        status: mapReportToTaskStatus(r.status),
        statusMessage: r.status_message || r.current_step,
        progress: r.progress,
      }));
    });
    return jsonRpc({ result: { tasks } });
  }

  return jsonRpc({ error: { code: -32601, message: `Method ${method} not found` } });
}
