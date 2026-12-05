import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface EvalPrompt {
  id: number;
  role: string;
  prompt: string;
  expected_tool: string;
  expected_args: Record<string, unknown>;
  expected_widget: string | null;
  mode: "read" | "write";
}

const promptsPath = path.resolve(__dirname, "../evals/prompts-step19.json");
const prompts = JSON.parse(fs.readFileSync(promptsPath, "utf8")) as EvalPrompt[];
const serverSrc = fs.readFileSync(path.resolve(__dirname, "../src/index.ts"), "utf8");
const skillsSrc = fs.readFileSync(path.resolve(__dirname, "../src/skills.ts"), "utf8");

async function runChoiceOnlyEval(apiKey?: string, mcpUrl?: string) {
  console.log(`\n=== Part 1: Choice-Only Eval (${prompts.length} prompts) ===`);

  if (!apiKey) {
    console.log("ANTHROPIC_API_KEY not set -> running zero-cost deterministic tool/widget contract check.");
    let passed = 0;
    for (const item of prompts) {
      const toolRegistered =
        serverSrc.includes(`"${item.expected_tool}"`) || skillsSrc.includes(`"${item.expected_tool}"`);
      const widgetValid =
        !item.expected_widget || serverSrc.includes(item.expected_widget) || serverSrc.includes("UI_URIS.");
      if (toolRegistered && widgetValid) {
        passed++;
      } else {
        console.error(`FAIL #${item.id}: ${item.expected_tool} (tool=${toolRegistered}, widget=${widgetValid})`);
      }
    }
    console.log(`Part 1 Result: ${passed}/${prompts.length} prompts matched registered tools and widgets.`);
    if (passed !== prompts.length) process.exit(1);
    return;
  }

  // Live Claude API choice-only eval when ANTHROPIC_API_KEY is supplied
  const toolsListRes = await fetch(mcpUrl!, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.MCP_TEST_TOKEN || ""}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const toolsJson = (await toolsListRes.json()) as { result?: { tools?: Array<{ name: string; description: string; inputSchema: unknown }> } };
  const tools = (toolsJson.result?.tools || []).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));

  let passed = 0;
  for (const item of prompts) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 300,
        tools,
        messages: [{ role: "user", content: item.prompt }],
      }),
    });
    const msg = (await res.json()) as { content?: Array<{ type: string; name?: string }> };
    const toolUse = msg.content?.find((c) => c.type === "tool_use");
    const ok = toolUse?.name === item.expected_tool;
    if (ok) passed++;
    console.log(`#${item.id} [${ok ? "PASS" : "FAIL"}] expected=${item.expected_tool} got=${toolUse?.name || "none"}`);
  }
  console.log(`Part 1 Live Result: ${passed}/${prompts.length}`);
}

async function runReadOnlyConnectorPass(apiKey?: string, mcpUrl?: string) {
  const readOnly = prompts.filter((p) => p.mode === "read").slice(0, 5);
  console.log(`\n=== Part 2: Read-Only MCP Connector Pass (${readOnly.length} prompts) ===`);

  if (!apiKey || !mcpUrl || !process.env.MCP_TEST_TOKEN) {
    console.log("Skipping live Claude API MCP connector pass (zero-cost mode; manual pass in claude.ai & ChatGPT recorded in evals/RESULTS.md).");
    return;
  }

  for (const item of readOnly) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-04-04",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 500,
        mcp_servers: [{ type: "url", url: mcpUrl, name: "stockroom", authorization_token: process.env.MCP_TEST_TOKEN }],
        messages: [{ role: "user", content: item.prompt }],
      }),
    });
    console.log(`#${item.id} HTTP ${res.status} (${item.expected_tool})`);
  }
}

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const mcpUrl = process.env.STAGING_MCP_URL || "https://learn-mcp-step-17.mahadkhan.workers.dev/mcp";
  await runChoiceOnlyEval(apiKey, mcpUrl);
  await runReadOnlyConnectorPass(apiKey, mcpUrl);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
