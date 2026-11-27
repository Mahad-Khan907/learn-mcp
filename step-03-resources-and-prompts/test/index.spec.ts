import { describe, it, expect, beforeEach } from "vitest";
import worker, { Env, Note } from "../src/index.js";

class MockKV {
  private store = new Map<string, { value: string; metadata?: any }>();

  async get(key: string, options?: any): Promise<any> {
    const item = this.store.get(key);
    return item ? item.value : null;
  }

  async put(key: string, value: string, options?: { metadata?: any }): Promise<void> {
    this.store.set(key, { value, metadata: options?.metadata });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(options?: { prefix?: string; limit?: number }): Promise<any> {
    const keys: { name: string; metadata?: any }[] = [];
    for (const [name, item] of this.store.entries()) {
      if (!options?.prefix || name.startsWith(options.prefix)) {
        keys.push({ name, metadata: item.metadata });
      }
      if (options?.limit && keys.length >= options.limit) break;
    }
    return { keys, list_complete: true, cursor: "" };
  }
}

describe("learn-mcp-step-03 primitives: tools, resources, and prompts", () => {
  let env: Env;

  beforeEach(async () => {
    const kv = new MockKV();
    // Seed initial note
    const seedNote: Note = {
      id: "note_seed_1",
      title: "Karachi Foods Account Note",
      content: "Ali confirmed their catalog order of 500 units.",
      tags: ["sales", "karachi-foods"],
      createdAt: "2026-11-27T12:00:00.000Z",
      updatedAt: "2026-11-27T12:00:00.000Z",
    };
    await kv.put(seedNote.id, JSON.stringify(seedNote), {
      metadata: { title: seedNote.title, createdAt: seedNote.createdAt },
    });

    env = {
      NOTES: kv as unknown as KVNamespace,
    };
  });

  async function callMcp(body: Record<string, any>) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    const text = await res.text();
    return { status: res.status, text };
  }

  it("serves health check on GET / with all 3 primitives declared", async () => {
    const req = new Request("http://localhost/");
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.status).toBe("ok");
    expect(body.service).toBe("learn-mcp-step-03");
    expect(body.primitives.tools).toContain("list_notes");
    expect(body.primitives.resources).toContain("note://{id}");
    expect(body.primitives.prompts).toContain("summarize_notes");
  });

  it("lists resources and reads a resource by note:// URI", async () => {
    // 1. resources/list
    const listRes = await callMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/list",
    });
    expect(listRes.status).toBe(200);
    expect(listRes.text).toContain("note://note_seed_1");
    expect(listRes.text).toContain("Karachi Foods Account Note");

    // 2. resources/read
    const readRes = await callMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: {
        uri: "note://note_seed_1",
      },
    });
    expect(readRes.status).toBe(200);
    expect(readRes.text).toContain("Ali confirmed their catalog order of 500 units.");
  });

  it("lists prompts and gets summarize_notes prompt template", async () => {
    // 1. prompts/list
    const listRes = await callMcp({
      jsonrpc: "2.0",
      id: 3,
      method: "prompts/list",
    });
    expect(listRes.status).toBe(200);
    expect(listRes.text).toContain("summarize_notes");

    // 2. prompts/get without args
    const getRes = await callMcp({
      jsonrpc: "2.0",
      id: 4,
      method: "prompts/get",
      params: {
        name: "summarize_notes",
        arguments: {},
      },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.text).toContain("executive summary");

    // 3. prompts/get with tag arg
    const getWithTagRes = await callMcp({
      jsonrpc: "2.0",
      id: 5,
      method: "prompts/get",
      params: {
        name: "summarize_notes",
        arguments: { tag: "urgent" },
      },
    });
    expect(getWithTagRes.status).toBe(200);
    expect(getWithTagRes.text).toContain("tagged with 'urgent'");
  });

  it("supports the full tools CRUD lifecycle", async () => {
    // create_note
    const createRes = await callMcp({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Lahore Traders Review",
          content: "Reviewed pricing strategy with Imran.",
          tags: ["pricing"],
        },
      },
    });
    expect(createRes.status).toBe(200);
    const match = createRes.text.match(/with ID \\"([^\\"]+)\\"/) || createRes.text.match(/with ID "([^"]+)"/);
    expect(match).not.toBeNull();
    const newId = match![1];

    // get_note
    const getRes = await callMcp({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: newId },
      },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.text).toContain("Reviewed pricing strategy");

    // delete_note
    const deleteRes = await callMcp({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: newId },
      },
    });
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.text).toContain("was permanently deleted");
  });
});
