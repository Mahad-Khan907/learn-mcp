import { Pool } from "@neondatabase/serverless";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deterministicTestEmbed, EXPECTED_DIMENSIONS, toPgVector } from "../src/embeddings";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVarsPath = path.resolve(__dirname, "../.dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    const match = content.match(/^DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
    if (match?.[1]) return match[1].trim();
  }
  throw new Error("DATABASE_URL not found in environment or .dev.vars");
}

async function main() {
  const pool = new Pool({ connectionString: loadDatabaseUrl() });
  try {
    const res = await pool.query<{ org_id: string; doc_id: string; source_title: string; content: string }>(
      "SELECT org_id, doc_id, source_title, content FROM supplier_docs ORDER BY org_id, doc_id;"
    );
    let updated = 0;
    for (const row of res.rows) {
      const vec = deterministicTestEmbed(`${row.source_title} ${row.content}`);
      if (vec.length !== EXPECTED_DIMENSIONS) {
        throw new Error(`Expected ${EXPECTED_DIMENSIONS} dimensions, got ${vec.length}`);
      }
      await pool.query("UPDATE supplier_docs SET embedding = $1::vector WHERE org_id = $2 AND doc_id = $3;", [
        toPgVector(vec),
        row.org_id,
        row.doc_id,
      ]);
      updated += 1;
    }
    console.log(`Embedded ${updated} supplier_docs rows (${EXPECTED_DIMENSIONS} dims).`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Embedding failed:", err);
  process.exit(1);
});
