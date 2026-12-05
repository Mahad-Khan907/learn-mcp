import {
  createTenantEnvelope,
  resolveTenantContext,
  withTenantDb,
  type TenantContext,
  type TenantEnvelope,
  type TenantEnv,
} from "./tenant";

export interface StockCsvRow {
  sku: string;
  delta_qty: number;
  reason: string;
  unit_cost_cents?: number;
}

export interface InvImportQueueMessage {
  importId: string;
  envelope: TenantEnvelope;
  rows: StockCsvRow[];
}

export interface QueueEnv extends TenantEnv {
  EVENTS_QUEUE?: Queue<InvImportQueueMessage>;
}

export function parseStockCsv(csvText: string): StockCsvRow[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const startIdx = lines[0].toLowerCase().startsWith("sku,") ? 1 : 0;
  const rows: StockCsvRow[] = [];
  for (let i = startIdx; i < lines.length; i++) {
    const [sku = "", deltaStr = "", reason = "stock_count", costStr = ""] = lines[i].split(",").map((c) => c.trim());
    const delta_qty = Number(deltaStr);
    const unit_cost_cents = costStr ? Number(costStr) : undefined;
    rows.push({
      sku,
      delta_qty: Number.isFinite(delta_qty) ? Math.trunc(delta_qty) : NaN,
      reason: reason || "stock_count",
      unit_cost_cents: unit_cost_cents !== undefined && Number.isFinite(unit_cost_cents) ? Math.trunc(unit_cost_cents) : undefined,
    });
  }
  return rows;
}

export async function startBulkStockImport(
  env: QueueEnv,
  tenant: TenantContext,
  csvText: string
): Promise<{ import_id: string; status: string; total_rows: number }> {
  const rows = parseStockCsv(csvText);
  if (rows.length === 0) {
    throw new Error("CSV payload is empty. Provide rows as: sku,delta_qty,reason[,unit_cost_cents]");
  }
  if (rows.length > 500) {
    throw new Error("CSV exceeds 500 rows per import batch.");
  }

  const importId = `IMP-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
  const envelope = createTenantEnvelope(tenant);

  await withTenantDb(env, tenant, async (sql) => {
    await sql`
      INSERT INTO inv_imports (org_id, import_id, user_id, status, total_rows, rows_done, rows_failed)
      VALUES (${tenant.orgId}, ${importId}, ${tenant.userId}, 'queued', ${rows.length}, 0, 0);
    `;
  });

  if (env.EVENTS_QUEUE) {
    await env.EVENTS_QUEUE.send({ importId, envelope, rows });
  } else {
    // Fallback synchronous processing when Queue binding is absent (local tests)
    await processImportMessage(env, { importId, envelope, rows });
  }

  return { import_id: importId, status: "queued", total_rows: rows.length };
}

export async function processImportMessage(env: QueueEnv, msg: InvImportQueueMessage): Promise<void> {
  // Authority at run time: re-check caller membership & role in D1 before touching Neon data
  const tenant = await resolveTenantContext(env, {
    userId: msg.envelope.userId,
    orgId: msg.envelope.orgId,
    email: "",
    name: "",
  });
  if (!tenant) {
    return;
  }

  await withTenantDb(env, tenant, async (sql) => {
    let rowsDone = 0;
    let rowsFailed = 0;
    const errors: Array<{ row: number; sku: string; reason: string }> = [];

    for (let idx = 0; idx < msg.rows.length; idx++) {
      const r = msg.rows[idx];
      if (!r.sku || !Number.isInteger(r.delta_qty)) {
        rowsFailed += 1;
        errors.push({ row: idx + 1, sku: r.sku || "(missing)", reason: "Invalid SKU or non-integer delta_qty" });
        continue;
      }

      const existing = (await sql`
        SELECT sku, on_hand_qty FROM inv_products WHERE org_id = ${tenant.orgId} AND sku = ${r.sku} LIMIT 1;
      `) as Array<{ sku: string; on_hand_qty: number }>;

      if (existing.length === 0) {
        rowsFailed += 1;
        errors.push({ row: idx + 1, sku: r.sku, reason: `SKU ${r.sku} not found in ${tenant.orgName}` });
        continue;
      }

      const nextQty = Math.max(0, existing[0].on_hand_qty + r.delta_qty);
      if (r.unit_cost_cents !== undefined && r.unit_cost_cents >= 0) {
        await sql`
          UPDATE inv_products
          SET on_hand_qty = ${nextQty}, unit_cost_cents = ${r.unit_cost_cents}
          WHERE org_id = ${tenant.orgId} AND sku = ${r.sku};
        `;
      } else {
        await sql`
          UPDATE inv_products
          SET on_hand_qty = ${nextQty}
          WHERE org_id = ${tenant.orgId} AND sku = ${r.sku};
        `;
      }

      const movId = `MOV-${msg.importId}-${idx + 1}`;
      await sql`
        INSERT INTO stock_movements (org_id, movement_id, sku, delta_qty, reason, actor_user_id, note)
        VALUES (${tenant.orgId}, ${movId}, ${r.sku}, ${r.delta_qty}, ${r.reason}, ${tenant.userId}, ${`Bulk import ${msg.importId}`})
        ON CONFLICT (org_id, movement_id) DO NOTHING;
      `;
      rowsDone += 1;
    }

    const finalStatus = rowsFailed > 0 && rowsDone === 0 ? "failed" : "completed";
    await sql`
      UPDATE inv_imports
      SET status = ${finalStatus},
          rows_done = ${rowsDone},
          rows_failed = ${rowsFailed},
          error_summary_json = ${JSON.stringify(errors)}::jsonb,
          updated_at = NOW()
      WHERE org_id = ${tenant.orgId} AND import_id = ${msg.importId};
    `;
  });
}

export async function handleImportQueueBatch(batch: MessageBatch<InvImportQueueMessage>, env: QueueEnv): Promise<void> {
  for (const message of batch.messages) {
    try {
      await processImportMessage(env, message.body);
      message.ack();
    } catch {
      message.retry();
    }
  }
}

export async function getImportStatusForUser(
  env: QueueEnv,
  tenant: TenantContext,
  importId: string
): Promise<Record<string, unknown> | null> {
  return withTenantDb(env, tenant, async (sql) => {
    const rows = (await sql`
      SELECT import_id, user_id, status, total_rows, rows_done, rows_failed, error_summary_json, created_at, updated_at
      FROM inv_imports
      WHERE org_id = ${tenant.orgId} AND import_id = ${importId}
      LIMIT 1;
    `) as Array<Record<string, unknown>>;
    return rows[0] ?? null;
  });
}
