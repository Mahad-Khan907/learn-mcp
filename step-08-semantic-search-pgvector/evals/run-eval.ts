import { Pool } from "@neondatabase/serverless";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deterministicTestEmbed, toPgVector } from "../src/embeddings";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface EvalItem {
  id: string;
  org_id: string;
  query: string;
  expected_document_id?: string;
  expected_line?: number;
  expected_abstain?: boolean;
}

const THRESHOLD = 0.35;

function getDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVarsPath = path.resolve(__dirname, "../.dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf-8");
    const match = content.match(/DATABASE_URL=["']?([^"'\r\n]+)["']?/);
    if (match) return match[1];
  }
  throw new Error("DATABASE_URL not found");
}

async function runEval() {
  const evalPath = path.resolve(__dirname, "retrieval.json");
  const items = JSON.parse(fs.readFileSync(evalPath, "utf-8")) as EvalItem[];
  const pool = new Pool({ connectionString: getDatabaseUrl() });
  const client = await pool.connect();

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let correctAbstains = 0;

  try {
    for (const item of items) {
      const vec = toPgVector(deterministicTestEmbed(item.query));
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE mcp_connector");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [item.org_id]);

      const res = await client.query(
        `SELECT document_id, line, content, (1 - (embedding <=> $1::vector)) AS similarity
         FROM policy_passages
         ORDER BY embedding <=> $1::vector ASC
         LIMIT 3`,
        [vec]
      );
      await client.query("COMMIT");

      const rows = res.rows as Array<{
        document_id: string;
        line: number;
        content: string;
        similarity: number;
      }>;
      const topSim = rows[0]?.similarity ?? 0;
      const abstained = rows.length === 0 || topSim < THRESHOLD;

      if (item.expected_abstain) {
        abstainTotal++;
        if (abstained) {
          correctAbstains++;
          console.log(`✓ [${item.id}] Abstained as expected (topSim=${topSim.toFixed(3)})`);
        } else {
          console.log(`✗ [${item.id}] Failed to abstain (topSim=${topSim.toFixed(3)})`);
        }
      } else {
        answerableTotal++;
        const matched =
          !abstained &&
          rows.some((r) => r.document_id === item.expected_document_id && r.line === item.expected_line);
        if (matched) {
          foundInTop3++;
          console.log(
            `✓ [${item.id}] Found ${item.expected_document_id}:${item.expected_line} in top 3 (topSim=${topSim.toFixed(3)})`
          );
        } else {
          console.log(
            `✗ [${item.id}] Missed ${item.expected_document_id}:${item.expected_line} (got ${rows
              .map((r) => `${r.document_id}:${r.line}@${Number(r.similarity).toFixed(2)}`)
              .join(", ")})`
          );
        }
      }
    }

    console.log(`\nRetrieval Summary:`);
    console.log(`- Found in top 3: ${foundInTop3}/${answerableTotal}`);
    console.log(`- Correct abstentions: ${correctAbstains}/${abstainTotal}`);

    if (foundInTop3 < answerableTotal || correctAbstains < abstainTotal) {
      process.exit(1);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

runEval().catch((err) => {
  console.error("Eval failed:", err);
  process.exit(1);
});
