import {
  createTenantEnvelope,
  resolveTenantContext,
  withTenantDb,
  type TenantContext,
  type TenantEnvelope,
  type TenantEnv,
} from "./tenant";

export const IMPORT_BATCH_SIZE = 50;
export const MAX_CSV_BYTES = 100 * 1024;
export const MAX_CSV_ROWS = 500;

export interface ParsedImportRow {
  row_number: number;
  customer_id: string;
  product_id: string;
  quantity: number;
  order_date?: string;
  parse_error?: string;
}

export interface ImportQueueMessage {
  envelope: TenantEnvelope;
  import_id: string;
  rows: ParsedImportRow[];
}

export interface QueueEnv extends TenantEnv {
  ORDER_IMPORTS_QUEUE?: Queue<ImportQueueMessage>;
}

/**
 * Parse and validate CSV text for bulk_import_orders.
 * Required header columns: customer_id, product_id, quantity (optional: order_date).
 */
export function parseOrderImportCsv(csvText: string): {
  ok: true;
  rows: ParsedImportRow[];
} | {
  ok: false;
  error: string;
} {
  if (!csvText || !csvText.trim()) {
    return { ok: false, error: "CSV input is empty. Provide a header row and at least 1 data row." };
  }

  const byteLen = new TextEncoder().encode(csvText).byteLength;
  if (byteLen > MAX_CSV_BYTES) {
    return {
      ok: false,
      error: `CSV size (${byteLen} bytes) exceeds the ${MAX_CSV_BYTES} byte limit for inline tool calls.`,
    };
  }

  const lines = csvText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return {
      ok: false,
      error: "CSV must include a header row (customer_id,product_id,quantity[,order_date]) and at least 1 data row.",
    };
  }

  const headers = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const custIdx = headers.indexOf("customer_id");
  const prodIdx = headers.indexOf("product_id");
  const qtyIdx = headers.indexOf("quantity");
  const dateIdx = headers.indexOf("order_date");

  if (custIdx === -1 || prodIdx === -1 || qtyIdx === -1) {
    return {
      ok: false,
      error: `Invalid CSV header "${lines[0]}". Required columns: customer_id, product_id, quantity (optional: order_date).`,
    };
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_CSV_ROWS) {
    return {
      ok: false,
      error: `CSV has ${dataLines.length} rows, exceeding the maximum of ${MAX_CSV_ROWS} rows per import.`,
    };
  }

  const rows: ParsedImportRow[] = dataLines.map((line, idx) => {
    const cols = line.split(",").map((c) => c.trim());
    const rowNumber = idx + 1;
    const customer_id = cols[custIdx] || "";
    const product_id = cols[prodIdx] || "";
    const qtyRaw = cols[qtyIdx] || "";
    const order_date = dateIdx !== -1 && cols[dateIdx] ? cols[dateIdx] : undefined;

    if (!customer_id || !product_id) {
      return {
        row_number: rowNumber,
        customer_id,
        product_id,
        quantity: 0,
        order_date,
        parse_error: "Missing customer_id or product_id.",
      };
    }

    const quantity = Number(qtyRaw);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
      return {
        row_number: rowNumber,
        customer_id,
        product_id,
        quantity: 0,
        order_date,
        parse_error: `Invalid quantity "${qtyRaw}" (must be an integer between 1 and 1000).`,
      };
    }

    if (order_date && !/^\d{4}-\d{2}-\d{2}$/.test(order_date)) {
      return {
        row_number: rowNumber,
        customer_id,
        product_id,
        quantity,
        order_date,
        parse_error: `Invalid order_date "${order_date}" (expected YYYY-MM-DD).`,
      };
    }

    return { row_number: rowNumber, customer_id, product_id, quantity, order_date };
  });

  return { ok: true, rows };
}

/**
 * Re-check D1 membership & import-capable role at consumer runtime.
 */
async function verifyRuntimeImportAuthority(
  env: QueueEnv,
  envelope: TenantEnvelope
): Promise<{ authorized: true; tenant: TenantContext } | { authorized: false; reason: string }> {
  const memberRow = await env.DB.prepare(
    `SELECT role FROM member WHERE userId = ? AND organizationId = ?`
  )
    .bind(envelope.userId, envelope.orgId)
    .first<{ role: string }>();

  if (!memberRow) {
    return {
      authorized: false,
      reason: `User ${envelope.userId} is no longer a member of organization ${envelope.orgId}.`,
    };
  }

  if (memberRow.role !== "admin" && memberRow.role !== "member") {
    return {
      authorized: false,
      reason: `User role "${memberRow.role}" is not permitted to import orders.`,
    };
  }

  const tenant = await resolveTenantContext(env, {
    userId: envelope.userId,
    orgId: envelope.orgId,
    email: "",
    name: "",
  });

  if (!tenant) {
    return {
      authorized: false,
      reason: `Unable to resolve active tenant context for user ${envelope.userId} in ${envelope.orgId}.`,
    };
  }

  return { authorized: true, tenant };
}

async function refreshImportCounters(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sql: any,
  orgId: string,
  importId: string
): Promise<void> {
  const counts = (await sql`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0)::INT AS done_count,
      COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)::INT AS failed_count
    FROM import_row_results
    WHERE org_id = ${orgId} AND import_id = ${importId};
  `) as Array<{ done_count: number; failed_count: number }>;

  const doneCount = counts[0]?.done_count ?? 0;
  const failedCount = counts[0]?.failed_count ?? 0;

  const imp = (await sql`
    SELECT total_rows, status FROM imports WHERE org_id = ${orgId} AND import_id = ${importId};
  `) as Array<{ total_rows: number; status: string }>;

  if (imp.length === 0 || imp[0].status === "refused") return;

  const totalRows = imp[0].total_rows;
  let nextStatus = "processing";
  if (doneCount + failedCount >= totalRows) {
    nextStatus = failedCount > 0 ? "completed_with_errors" : "completed";
  }

  await sql`
    UPDATE imports
    SET rows_done = ${doneCount},
        rows_failed = ${failedCount},
        status = ${nextStatus},
        updated_at = NOW()
    WHERE org_id = ${orgId} AND import_id = ${importId};
  `;
}

/**
 * Enqueue a validated CSV import in batches of 50 wrapped in the Step 7 tenant envelope.
 */
export async function startBulkOrderImport(
  env: QueueEnv,
  tenant: TenantContext,
  csvText: string
): Promise<
  | { ok: true; import_id: string; total_rows: number; batches_queued: number; status: string }
  | { ok: false; error: string }
> {
  if (!env.ORDER_IMPORTS_QUEUE) {
    return { ok: false, error: "ORDER_IMPORTS_QUEUE binding is not configured." };
  }

  const parsed = parseOrderImportCsv(csvText);
  if (!parsed.ok) {
    return parsed;
  }

  const importId = `IMP-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
  const totalRows = parsed.rows.length;

  await withTenantDb(env, tenant, async (sql) => {
    await sql`
      INSERT INTO imports (org_id, import_id, user_id, status, total_rows, rows_done, rows_failed)
      VALUES (${tenant.orgId}, ${importId}, ${tenant.userId}, 'queued', ${totalRows}, 0, 0);
    `;
  });

  const envelope = createTenantEnvelope(tenant, importId);
  const batches: ImportQueueMessage[] = [];
  for (let i = 0; i < parsed.rows.length; i += IMPORT_BATCH_SIZE) {
    batches.push({
      envelope,
      import_id: importId,
      rows: parsed.rows.slice(i, i + IMPORT_BATCH_SIZE),
    });
  }

  for (const msg of batches) {
    await env.ORDER_IMPORTS_QUEUE.send(msg);
  }

  return {
    ok: true,
    import_id: importId,
    total_rows: totalRows,
    batches_queued: batches.length,
    status: "queued",
  };
}

/**
 * Fetch status for an import owned by the signed-in user and company.
 */
export async function getImportStatusForUser(env: QueueEnv, tenant: TenantContext, importId: string) {
  return await withTenantDb(env, tenant, async (sql) => {
    const impRows = (await sql`
      SELECT import_id, user_id, status, total_rows, rows_done, rows_failed, refusal_reason, created_at, updated_at
      FROM imports
      WHERE org_id = ${tenant.orgId} AND import_id = ${importId} AND user_id = ${tenant.userId};
    `) as Array<{
      import_id: string;
      user_id: string;
      status: string;
      total_rows: number;
      rows_done: number;
      rows_failed: number;
      refusal_reason: string | null;
      created_at: string;
      updated_at: string;
    }>;

    if (impRows.length === 0) {
      return null;
    }

    const imp = impRows[0];
    const failedRows = (await sql`
      SELECT row_number, error_reason
      FROM import_row_results
      WHERE org_id = ${tenant.orgId} AND import_id = ${importId} AND status = 'failed'
      ORDER BY row_number ASC
      LIMIT 20;
    `) as Array<{ row_number: number; error_reason: string | null }>;

    const finished =
      imp.status === "completed" || imp.status === "completed_with_errors" || imp.status === "refused";

    return {
      import_id: imp.import_id,
      company: tenant.orgName,
      status: imp.status,
      finished,
      total_rows: imp.total_rows,
      rows_done: imp.rows_done,
      rows_failed: imp.rows_failed,
      ...(imp.refusal_reason ? { refusal_reason: imp.refusal_reason } : {}),
      failed_rows: failedRows.map((r) => ({ row_number: r.row_number, reason: r.error_reason || "Unknown error" })),
      ...(imp.rows_failed > 20
        ? {
            failed_rows_truncated: true,
            failure_summary: `Showing first 20 of ${imp.rows_failed} failed rows.`,
          }
        : {}),
    };
  });
}

/**
 * Process a Cloudflare Queue batch (both main order-imports queue and DLQ).
 */
export async function handleImportQueueBatch(
  batch: MessageBatch<ImportQueueMessage>,
  env: QueueEnv
): Promise<void> {
  const isDlq = batch.queue.endsWith("-dlq");

  for (const msg of batch.messages) {
    const body = msg.body;
    if (!body?.envelope?.orgId || !body?.envelope?.userId || !body?.import_id || !Array.isArray(body.rows)) {
      msg.ack();
      continue;
    }

    const { envelope, import_id, rows } = body;

    if (isDlq) {
      const dlqTenant: TenantContext = {
        orgId: envelope.orgId,
        userId: envelope.userId,
        role: "member",
        tier: "shared",
        orgName: envelope.orgId,
        userName: envelope.userId,
        email: "",
        dbBinding: "DATABASE_URL",
      };

      await withTenantDb(env, dlqTenant, async (sql) => {
        for (const row of rows) {
          await sql`
            INSERT INTO import_row_results (org_id, import_id, row_number, status, error_reason)
            VALUES (${envelope.orgId}, ${import_id}, ${row.row_number}, 'failed', 'Exhausted queue retries (moved to dead-letter queue).')
            ON CONFLICT (org_id, import_id, row_number) DO NOTHING;
          `;
        }
        await refreshImportCounters(sql, envelope.orgId, import_id);
      });
      msg.ack();
      continue;
    }

    // Re-check runtime authority in D1 before processing batch
    const authCheck = await verifyRuntimeImportAuthority(env, envelope);
    if (!authCheck.authorized) {
      const refusedTenant: TenantContext = {
        orgId: envelope.orgId,
        userId: envelope.userId,
        role: "member",
        tier: "shared",
        orgName: envelope.orgId,
        userName: envelope.userId,
        email: "",
        dbBinding: "DATABASE_URL",
      };
      await withTenantDb(env, refusedTenant, async (sql) => {
        await sql`
          UPDATE imports
          SET status = 'refused',
              refusal_reason = ${authCheck.reason},
              updated_at = NOW()
          WHERE org_id = ${envelope.orgId} AND import_id = ${import_id};
        `;
        for (const row of rows) {
          await sql`
            INSERT INTO import_row_results (org_id, import_id, row_number, status, error_reason)
            VALUES (${envelope.orgId}, ${import_id}, ${row.row_number}, 'failed', ${`Import refused: ${authCheck.reason}`})
            ON CONFLICT (org_id, import_id, row_number) DO NOTHING;
          `;
        }
        const counts = (await sql`
          SELECT
            COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0)::INT AS done_count,
            COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)::INT AS failed_count
          FROM import_row_results
          WHERE org_id = ${envelope.orgId} AND import_id = ${import_id};
        `) as Array<{ done_count: number; failed_count: number }>;
        await sql`
          UPDATE imports
          SET rows_done = ${counts[0]?.done_count ?? 0},
              rows_failed = ${counts[0]?.failed_count ?? 0},
              updated_at = NOW()
          WHERE org_id = ${envelope.orgId} AND import_id = ${import_id};
        `;
      });
      msg.ack();
      continue;
    }

    const tenant = authCheck.tenant;
    await withTenantDb(env, tenant, async (sql) => {
      const impCheck = (await sql`
        SELECT status FROM imports WHERE org_id = ${tenant.orgId} AND import_id = ${import_id};
      `) as Array<{ status: string }>;

      if (impCheck.length === 0 || impCheck[0].status === "refused") {
        return;
      }

      for (const row of rows) {
        const already = (await sql`
          SELECT status FROM import_row_results
          WHERE org_id = ${tenant.orgId} AND import_id = ${import_id} AND row_number = ${row.row_number};
        `) as Array<{ status: string }>;
        if (already.length > 0) continue;

        if (row.parse_error) {
          await sql`
            INSERT INTO import_row_results (org_id, import_id, row_number, status, error_reason)
            VALUES (${tenant.orgId}, ${import_id}, ${row.row_number}, 'failed', ${row.parse_error})
            ON CONFLICT (org_id, import_id, row_number) DO NOTHING;
          `;
          continue;
        }

        const custRows = (await sql`
          SELECT customer_id FROM customers WHERE org_id = ${tenant.orgId} AND customer_id = ${row.customer_id};
        `) as Array<{ customer_id: string }>;
        if (custRows.length === 0) {
          await sql`
            INSERT INTO import_row_results (org_id, import_id, row_number, status, error_reason)
            VALUES (${tenant.orgId}, ${import_id}, ${row.row_number}, 'failed', ${`Customer "${row.customer_id}" not found in ${tenant.orgName}.`})
            ON CONFLICT (org_id, import_id, row_number) DO NOTHING;
          `;
          continue;
        }

        const prodRows = (await sql`
          SELECT product_id, catalog_price FROM products WHERE org_id = ${tenant.orgId} AND product_id = ${row.product_id};
        `) as Array<{ product_id: string; catalog_price: string }>;
        if (prodRows.length === 0) {
          await sql`
            INSERT INTO import_row_results (org_id, import_id, row_number, status, error_reason)
            VALUES (${tenant.orgId}, ${import_id}, ${row.row_number}, 'failed', ${`Product "${row.product_id}" not found in ${tenant.orgName}.`})
            ON CONFLICT (org_id, import_id, row_number) DO NOTHING;
          `;
          continue;
        }

        const orderId = `ORD-${import_id.slice(-6)}-R${row.row_number}`;
        const targetDate = row.order_date || new Date().toISOString().slice(0, 10);
        const unitPrice = parseFloat(prodRows[0].catalog_price);

        await sql`
          INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
          VALUES (${tenant.orgId}, ${orderId}, ${row.customer_id}, ${targetDate}::DATE, 'completed')
          ON CONFLICT (org_id, order_id) DO NOTHING;
        `;

        await sql`
          INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
          VALUES (${tenant.orgId}, ${orderId}, 1, ${row.product_id}, ${row.quantity}, ${unitPrice})
          ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
        `;

        await sql`
          INSERT INTO import_row_results (org_id, import_id, row_number, status, order_id)
          VALUES (${tenant.orgId}, ${import_id}, ${row.row_number}, 'done', ${orderId})
          ON CONFLICT (org_id, import_id, row_number) DO NOTHING;
        `;
      }

      await refreshImportCounters(sql, tenant.orgId, import_id);
    });

    msg.ack();
  }
}
