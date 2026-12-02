// 공식 Streamable HTTP MCP만 호출한다. 쓰기는 전송 결과가 불명확해도 자동 재전송하지 않는다.
import { MCP_URL, PROTOCOL, McpError, REQUIRED_TOOLS, delay, digest, requireThat, toolContract } from "./core.mjs";

export async function readRpc(response, id) {
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("application/json")) return check(await response.json(), id);
  requireThat(type.includes("text/event-stream") && response.body, "invalid_mcp_content_type");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new McpError("incomplete_mcp_stream");
      size += value.length;
      requireThat(size <= 8_000_000, "mcp_response_too_large");
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const message = JSON.parse(data);
        if (message.id === id) return check(message, id);
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}
function check(message, id) {
  requireThat(message?.jsonrpc === "2.0" && message.id === id, "invalid_mcp_response");
  if (message.error) throw new McpError("mcp_rpc_error");
  requireThat(message.result && typeof message.result === "object", "missing_mcp_result");
  return message.result;
}
export function toolData(result) {
  requireThat(!result.isError, "mcp_tool_error");
  if (result.structuredContent) return result.structuredContent;
  const parts = (result.content ?? []).filter((item) => item.type === "text");
  requireThat(parts.length === 1, "unsupported_tool_result");
  try { return JSON.parse(parts[0].text); } catch { return { text: parts[0].text }; }
}
export function createMcpClient({ tokens, fetchImpl = fetch, sleep = delay, audit = () => {}, timeoutMs = 60_000 }) {
  let sequence = 0, tools = [], contractHash = null;
  const metrics = { requests: 0, retries: 0, duration_ms: 0 };
  async function rpc(method, params, readOnly = false) {
    const id = ++sequence;
    const start = Date.now();
    for (let attempt = 0; ; attempt++) {
      const headers = { Authorization: `Bearer ${await tokens.accessToken()}`, "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL, "Mcp-Method": method };
      if (method === "tools/call") headers["Mcp-Name"] = params.name;
      // 알려지지 않은 헤더 매핑은 추측하지 않고 계약 검증 단계에서 중단한다.
      const body = { jsonrpc: "2.0", id, method, params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "idealens-pr-mcp", version: "1.0.0" },
      } } };
      let response;
      try {
        metrics.requests++;
        response = await fetchImpl(MCP_URL, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
        if (response.status === 401) throw new McpError("mcp_reauthorization_required");
        if (response.status === 403) throw new McpError("mcp_permission_denied");
        if (!response.ok) throw new McpError(response.status === 429 ? "mcp_rate_limit" : response.status >= 500 ? "mcp_server_error" : "mcp_http_error");
        const result = await readRpc(response, id);
        metrics.duration_ms += Date.now() - start;
        audit({ method, tool: params.name, status: "ok", attempts: attempt + 1, duration_ms: Date.now() - start });
        return result;
      } catch (error) {
        const code = error instanceof McpError ? error.code : "mcp_transport_error";
        const transient = ["mcp_rate_limit", "mcp_server_error", "mcp_transport_error", "incomplete_mcp_stream"].includes(code);
        if (!readOnly || !transient || attempt >= 2) {
          audit({ method, tool: params.name, status: code, attempts: attempt + 1, duration_ms: Date.now() - start });
          throw new McpError(!readOnly && transient ? "write_outcome_unknown" : code);
        }
        const wait = Number(response?.headers.get("retry-after")) * 1000 || 1000 * 2 ** attempt;
        requireThat(wait <= 60_000, "mcp_retry_budget_exceeded");
        metrics.retries++;
        await sleep(wait);
      }
    }
  }
  return {
    metrics,
    async discover() {
      tools = [];
      const seen = new Set(); let cursor;
      do {
        const page = await rpc("tools/list", cursor ? { cursor } : {}, true);
        requireThat(Array.isArray(page.tools), "invalid_tool_catalog");
        tools.push(...page.tools);
        cursor = page.nextCursor;
        requireThat(!cursor || !seen.has(cursor), "repeated_tool_cursor");
        seen.add(cursor);
        requireThat(seen.size <= 100, "tool_catalog_too_large");
      } while (cursor);
      requireThat(new Set(tools.map((tool) => tool.name)).size === tools.length, "duplicate_tool_name");
      const contract = toolContract(tools);
      requireThat(!JSON.stringify(contract).includes('"x-mcp-header"'), "unsupported_tool_header_mapping");
      contractHash = digest(contract);
      return { contract, hash: contractHash };
    },
    async call(name, args) {
      requireThat(contractHash && REQUIRED_TOOLS.includes(name), "tool_not_allowed");
      const readOnly = ["notion-fetch", "notion-query-data-sources", "notion-get-async-task", "notion-get-self"].includes(name);
      let data = toolData(await rpc("tools/call", { name, arguments: args }, readOnly));
      for (let poll = 0; data.async_task || data.object === "async_task"; poll++) {
        const task = data.async_task ?? data;
        if (task.status === "succeeded") { data = task.result; break; }
        requireThat(task.status !== "failed", "mcp_async_failed");
        requireThat(poll < 30 && typeof task.id === "string", "mcp_async_unresolved");
        const wait = Math.max(1000, Number(task.poll_after_seconds ?? 2) * 1000);
        requireThat(wait <= 60_000, "mcp_async_unresolved");
        await sleep(wait);
        data = toolData(await rpc("tools/call", { name: "notion-get-async-task", arguments: { task_id: task.id } }, true));
      }
      requireThat(data && !data.error, "mcp_tool_error");
      requireThat(!data.warnings?.length && !data.notices?.length, "mcp_partial_result");
      return data;
    },
  };
}
