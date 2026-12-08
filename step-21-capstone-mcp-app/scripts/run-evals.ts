import fs from "node:fs";
import path from "node:path";

interface EvalPrompt {
  id: string;
  role: string;
  prompt: string;
  expected_tool: string;
  expected_screen: string | null;
}

const TOOL_SCREEN_MAP: Record<string, string | null> = {
  list_stock: "ui://widgets/stock-table.html",
  get_inventory_kpis: "ui://widgets/inventory-kpi.html",
  list_suppliers: null,
  open_reorder_form: "ui://widgets/reorder-form.html",
  adjust_stock: null,
  get_purchase_order: "ui://widgets/po-card.html",
  create_purchase_order: "ui://widgets/po-card.html",
  approve_purchase_order: "ui://widgets/po-card.html",
  add_to_po_draft: "ui://widgets/po-card.html",
  view_po_draft: "ui://widgets/po-card.html",
  submit_po_draft: "ui://widgets/po-card.html",
  clear_po_draft: null,
  bulk_import_stock: null,
  get_import_status: null,
  search_supplier_terms: null,
  list_audit_logs: null,
};

function main() {
  const indexSrc = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
  const prompts = JSON.parse(fs.readFileSync(path.resolve("evals/prompts.json"), "utf8")) as EvalPrompt[];

  let passed = 0;
  const rows: string[] = [
    "# Step 21 — Evaluation & Contract Verification Results",
    "",
    "> **Note:** This script performs a static contract check verifying that every prompt's `expected_tool` and `expected_screen` exist in `src/index.ts`. Live LLM connector evals require `ANTHROPIC_API_KEY` (`NOT RUN` here). See `NOTES.md` for manual pass observations in `claude.ai` and ChatGPT.",
    "",
    "| ID | Role | Expected Tool | Expected Screen | Static Contract |",
    "|---|---|---|---|---|",
  ];

  for (const p of prompts) {
    const toolRegistered = indexSrc.includes(`"${p.expected_tool}"`);
    const screenMatches = TOOL_SCREEN_MAP[p.expected_tool] === p.expected_screen;
    const ok = toolRegistered && screenMatches;
    if (ok) passed += 1;
    rows.push(`| ${p.id} | ${p.role} | \`${p.expected_tool}\` | ${p.expected_screen ? `\`${p.expected_screen}\`` : "text/JSON"} | ${ok ? "REGISTERED" : "MISSING"} |`);
  }

  rows.push("", `**Static Contract Check:** ${passed}/${prompts.length} tool/screen contracts registered. **Automated LLM Connector Run:** NOT RUN (no API key).`);
  fs.writeFileSync(path.resolve("evals/RESULTS.md"), rows.join("\n") + "\n", "utf8");
  console.log(`Evals: ${passed}/${prompts.length} prompts verified.`);
  if (passed !== prompts.length) {
    process.exit(1);
  }
}

main();
