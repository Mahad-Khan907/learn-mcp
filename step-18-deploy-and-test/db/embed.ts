import { Pool } from "@neondatabase/serverless";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deterministicTestEmbed, EXPECTED_DIMENSIONS, toPgVector } from "../src/embeddings";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface SeedPolicyDoc {
  org_id: string;
  document_id: string;
  title: string;
  lines: string[];
}

export const SEED_POLICIES: SeedPolicyDoc[] = [
  // =========================================================================
  // ORG ACME (Shared RLS Tier)
  // =========================================================================
  {
    org_id: "org_acme",
    document_id: "discount-policy.md",
    title: "Acme Discount Policy",
    lines: [
      "Rule 1: Standard volume discount is up to 10% on orders exceeding 25 units.",
      "Rule 2: New customer welcome discount is up to 15% on the first order with sales manager approval.",
      "Rule 3: Clearance and promotional bundle items are final sale with 0% additional discount.",
    ],
  },
  {
    org_id: "org_acme",
    document_id: "returns-policy.md",
    title: "Acme Returns & Refund Policy",
    lines: [
      "Rule 1: Unopened items in original packaging are eligible for a full refund within 30 days of delivery.",
      "Rule 2: Opened items may be returned within 14 days for a refund subject to a 15% restocking fee if undamaged.",
      "Rule 3: Custom-configured hardware and calibrated telemetry kits are non-returnable unless defective on arrival.",
    ],
  },
  {
    org_id: "org_acme",
    document_id: "credit-terms.md",
    title: "Acme Credit & Payment Terms",
    lines: [
      "Rule 1: Verified business accounts receive standard Net 30 payment terms from invoice date.",
      "Rule 2: Credit limits up to $25,000 may be approved by account directors without CFO sign-off.",
    ],
  },

  // =========================================================================
  // ORG BETA (Enterprise Tier — Lower New-Customer Discount Limit)
  // =========================================================================
  {
    org_id: "org_beta",
    document_id: "discount-policy.md",
    title: "Beta Industries Discount Policy",
    lines: [
      "Rule 1: Maximum discount for a new customer is strictly 5% on their initial purchase order.",
      "Rule 2: Annual enterprise contracts qualify for a 12% volume rebate settled at year-end.",
    ],
  },
  {
    org_id: "org_beta",
    document_id: "returns-policy.md",
    title: "Beta Industries Returns Policy",
    lines: [
      "Rule 1: All return requests require an authorized RMA number issued within 15 days of receipt.",
      "Rule 2: Opened sterile supplies or cold-chain items cannot be returned due to regulatory compliance.",
    ],
  },
  {
    org_id: "org_beta",
    document_id: "credit-terms.md",
    title: "Beta Industries Credit Terms",
    lines: [
      "Rule 1: New accounts operate on Net 15 payment terms; partners with 2+ years history qualify for Net 45.",
      "Rule 2: Late invoices beyond 10 days past due incur a 1.5% monthly finance charge.",
    ],
  },
];

function getDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVarsPath = path.resolve(__dirname, "../.dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf-8");
    const match = content.match(/DATABASE_URL=["']?([^"'\r\n]+)["']?/);
    if (match) return match[1];
  }
  throw new Error("DATABASE_URL not found in environment or .dev.vars");
}

async function embedTextForCli(text: string): Promise<number[]> {
  const apiToken = process.env.WORKERS_AI_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

  if (apiToken && accountId) {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: [text] }),
      }
    );
    if (!res.ok) {
      throw new Error(`Workers AI API error (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { result?: { data?: number[][] } };
    const vec = json.result?.data?.[0];
    if (!Array.isArray(vec) || vec.length !== EXPECTED_DIMENSIONS) {
      throw new Error(`Invalid Workers AI dimensions: ${Array.isArray(vec) ? vec.length : "none"}`);
    }
    return vec;
  }

  return deterministicTestEmbed(text);
}

async function main() {
  const url = getDatabaseUrl();
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();

  const usingRealAi = Boolean(process.env.WORKERS_AI_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID);
  console.log(`Seeding policy passages & product embeddings (${usingRealAi ? "Workers AI bge-m3" : "deterministic test embedder"})...`);

  try {
    for (const doc of SEED_POLICIES) {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE mcp_connector");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [doc.org_id]);

      await client.query(
        `INSERT INTO policy_documents (org_id, document_id, title, version, updated_at)
         VALUES ($1, $2, $3, 1, NOW())
         ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, updated_at = NOW()`,
        [doc.org_id, doc.document_id, doc.title]
      );

      await client.query(`DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`, [
        doc.org_id,
        doc.document_id,
      ]);

      for (let i = 0; i < doc.lines.length; i++) {
        const lineNum = i + 1;
        const content = doc.lines[i];
        const vec = await embedTextForCli(content);
        await client.query(
          `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [doc.org_id, doc.document_id, lineNum, content, toPgVector(vec)]
        );
      }

      await client.query("COMMIT");
      console.log(`✓ Embedded ${doc.org_id}/${doc.document_id} (${doc.lines.length} passages)`);
    }

    // Embed product descriptions per tenant
    for (const orgId of ["org_acme", "org_beta"]) {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE mcp_connector");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

      const res = await client.query(
        `SELECT product_id, name, COALESCE(description, name) AS desc_text FROM products WHERE org_id = $1`,
        [orgId]
      );
      for (const row of res.rows as Array<{ product_id: string; name: string; desc_text: string }>) {
        const vec = await embedTextForCli(`${row.name}: ${row.desc_text}`);
        await client.query(
          `UPDATE products SET description_embedding = $1::vector WHERE org_id = $2 AND product_id = $3`,
          [toPgVector(vec), orgId, row.product_id]
        );
      }
      await client.query("COMMIT");
      console.log(`✓ Embedded ${res.rows.length} products for ${orgId}`);
    }
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {}
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    console.error("Embedding seed failed:", err);
    process.exit(1);
  });
}
