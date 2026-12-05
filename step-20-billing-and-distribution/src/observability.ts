export interface ToolCallLog {
  type: "tool_call";
  timestamp: string;
  traceId: string;
  tool: string;
  orgId: string;
  userId: string;
  durationMs: number;
  result: "ok" | "error" | "denied" | "confirmation_required";
  errorType?: string;
}

export interface SpanRecord {
  type: "span";
  timestamp: string;
  traceId: string;
  spanId: string;
  name: string;
  durationMs: number;
  status: "ok" | "error";
  attributes?: Record<string, string | number | boolean>;
  errorType?: string;
}

export function createTraceId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/**
 * Emit a structured JSON log for every MCP tool call.
 * Never logs secrets, tokens, SQL connection strings, or full PII.
 */
export function logToolCall(entry: Omit<ToolCallLog, "type" | "timestamp" | "traceId"> & { traceId?: string }): void {
  const record: ToolCallLog = {
    type: "tool_call",
    timestamp: new Date().toISOString(),
    traceId: entry.traceId || createTraceId(),
    tool: entry.tool,
    orgId: entry.orgId,
    userId: entry.userId,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
    result: entry.result,
    ...(entry.errorType ? { errorType: entry.errorType } : {}),
  };
  console.log(JSON.stringify(record));
}

/**
 * Measure and emit a custom span around DB transactions, Queue publishes, or Workflow calls.
 */
export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>,
  traceId?: string
): Promise<T> {
  const started = Date.now();
  const activeTraceId = traceId || createTraceId();
  const spanId = crypto.randomUUID().slice(0, 16);
  try {
    const res = await fn();
    const span: SpanRecord = {
      type: "span",
      timestamp: new Date().toISOString(),
      traceId: activeTraceId,
      spanId,
      name,
      durationMs: Math.max(0, Date.now() - started),
      status: "ok",
      attributes,
    };
    console.log(JSON.stringify(span));
    return res;
  } catch (err: unknown) {
    const errorType = err instanceof Error ? err.name : "UnknownError";
    const span: SpanRecord = {
      type: "span",
      timestamp: new Date().toISOString(),
      traceId: activeTraceId,
      spanId,
      name,
      durationMs: Math.max(0, Date.now() - started),
      status: "error",
      attributes,
      errorType,
    };
    console.log(JSON.stringify(span));
    throw err;
  }
}
