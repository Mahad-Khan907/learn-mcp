import { describe, it, expect, beforeEach } from "vitest";
import worker, { Env, Note } from "../src/index.js";

// Mock KVNamespace for local testing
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

describe("learn-mcp-step-02 notes tools", () => {
  let env: Env;

  beforeEach(() => {
    env = {
      NOTES: new MockKV() as unknown as KVNamespace,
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

  it("serves health check on GET /", async () => {
    const req = new Request("http://localhost/");
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; service: string };
    expect(body.status).toBe("ok");
    expect(body.service).toBe("learn-mcp-step-02");
  });

  it("lists all 4 tools with correct annotations in tools/list", async () => {
    const { status, text } = await callMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(status).toBe(200);
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("create_note");
    expect(text).toContain("delete_note");
    expect(text).toContain('"readOnlyHint":true');
    expect(text).toContain('"destructiveHint":true');
  });

  it("creates a note, retrieves it, lists it, and deletes it", async () => {
    // 1. create_note
    const createRes = await callMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Karachi Foods Order",
          content: "Called Ali at Karachi Foods, wants a price list on Friday.",
          tags: ["sales", "karachi-foods"],
        },
      },
    });
    expect(createRes.status).toBe(200);
    expect(createRes.text).toContain("Successfully created note");
    expect(createRes.text).toContain("Karachi Foods Order");

    // Extract generated ID from text summary or JSON
    const match = createRes.text.match(/with ID \\"([^\\"]+)\\"/) || createRes.text.match(/with ID "([^"]+)"/);
    expect(match).not.toBeNull();
    const noteId = match![1];

    // 2. get_note
    const getRes = await callMcp({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: noteId },
      },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.text).toContain("Called Ali at Karachi Foods");
    expect(getRes.text).toContain(noteId);

    // 3. list_notes
    const listRes = await callMcp({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "list_notes",
        arguments: {},
      },
    });
    expect(listRes.status).toBe(200);
    expect(listRes.text).toContain(noteId);

    // 4. delete_note
    const deleteRes = await callMcp({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: noteId },
      },
    });
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.text).toContain("was permanently deleted");

    // 5. get_note after delete returns recoverable error
    const getDeletedRes = await callMcp({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: noteId },
      },
    });
    expect(getDeletedRes.status).toBe(200);
    expect(getDeletedRes.text).toContain("was not found");
  });
});
