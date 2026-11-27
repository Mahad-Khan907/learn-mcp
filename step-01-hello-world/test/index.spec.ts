import { describe, it, expect } from "vitest";
import worker from "../src/index.js";

describe("learn-mcp-step-01 worker", () => {
  it("serves health check on GET /", async () => {
    const req = new Request("http://localhost/");
    const res = await worker.fetch(req, {}, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; service: string };
    expect(body.status).toBe("ok");
    expect(body.service).toBe("learn-mcp-step-01");
  });

  it("handles 20 concurrent tools/call requests to greet without state leakage", async () => {
    const count = 20;
    const names = Array.from({ length: count }, (_, i) => `Student_${i + 1}`);

    const responses = await Promise.all(
      names.map(async (name, index) => {
        const body = {
          jsonrpc: "2.0",
          id: index + 1,
          method: "tools/call",
          params: {
            name: "greet",
            arguments: { name },
          },
        };

        const req = new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Host": "localhost",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
          },
          body: JSON.stringify(body),
        });

        const res = await worker.fetch(req, {}, {} as ExecutionContext);
        const text = await res.text();
        expect(res.status).toBe(200);
        return { name, text };
      })
    );

    for (const { name, text } of responses) {
      expect(text).toContain(`Hello, ${name}!`);
    }
  });

  it("handles get_time with valid timezone and UTC fallback", async () => {
    const reqUtc = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "time-1",
        method: "tools/call",
        params: {
          name: "get_time",
          arguments: {},
        },
      }),
    });
    const resUtc = await worker.fetch(reqUtc, {}, {} as ExecutionContext);
    expect(resUtc.status).toBe(200);
    const textUtc = await resUtc.text();
    expect(textUtc).toContain("The current time is:");

    const reqTz = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "time-2",
        method: "tools/call",
        params: {
          name: "get_time",
          arguments: { timezone: "UTC" },
        },
      }),
    });
    const resTz = await worker.fetch(reqTz, {}, {} as ExecutionContext);
    expect(resTz.status).toBe(200);
    const textTz = await resTz.text();
    expect(textTz).toContain("in UTC is:");
  });
});
