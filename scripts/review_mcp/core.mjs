// MCP 전용 설정, 계약 지문과 외부 응답에 노출되지 않는 오류 분류.
import { createHash } from "node:crypto";

export const MCP_URL = "https://mcp.notion.com/mcp";
export const PROTOCOL = "2026-07-28";
export const REQUIRED_TOOLS = ["notion-fetch", "notion-query-data-sources", "notion-create-pages", "notion-update-page", "notion-get-async-task", "notion-get-self"];
export class McpError extends Error {
  constructor(code) { super(code); this.code = code; }
}
export function requireThat(condition, code) { if (!condition) throw new McpError(code); }
export const canonical = (value) => JSON.stringify(sort(value));
function sort(value) {
  if (Array.isArray(value)) return value.map(sort);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sort(value[key])]));
  return value;
}
export const digest = (value) => createHash("sha256").update(canonical(value)).digest("hex");
export function notionId(value) {
  const raw = String(value ?? "").replaceAll("-", "");
  requireThat(/^[0-9a-f]{32}$/i.test(raw), "invalid_notion_id");
  return raw.toLowerCase();
}
export function toolContract(tools) {
  return REQUIRED_TOOLS.map((name) => {
    const tool = tools.find((item) => item.name === name);
    requireThat(tool?.inputSchema, "missing_required_tool");
    return { name, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema ?? null, annotations: tool.annotations ?? {} };
  });
}
export function configuration(env) {
  const repository = env.GITHUB_REPOSITORY;
  requireThat(/^[\w.-]+\/[\w.-]+$/.test(repository ?? ""), "invalid_repository");
  const names = ["ROOT_PAGE", "PR_DATABASE", "CARD_DATABASE", "MEMORY_PAGE", "STATE_DATABASE", "SANDBOX_PAGE"];
  const ids = Object.fromEntries(names.map((name) => [name, notionId(env[`NOTION_MCP_${name}_ID`])]));
  requireThat(new Set(Object.values(ids)).size === names.length, "duplicate_mcp_destination");
  const protectedIds = ["DASHBOARD_PAGE", "PR_DATABASE", "CARD_DATABASE", "MEMORY_PAGE", "SANDBOX_PAGE"]
    .map((name) => env[`NOTION_${name}_ID`]).filter(Boolean).map(notionId);
  requireThat(protectedIds.length >= 3, "production_ids_required_for_isolation");
  requireThat(Object.values(ids).every((id) => !protectedIds.includes(id)), "production_destination_forbidden");
  const workspaceId = notionId(env.NOTION_MCP_WORKSPACE_ID);
  return { repository, ids, protectedIds, workspaceId, enabled: env.NOTION_MCP_ENABLED === "true",
    contractHash: env.NOTION_MCP_CONTRACT_SHA256 ?? "", verifiedHash: env.NOTION_MCP_VERIFIED_CONTRACT_SHA256 ?? "" };
}
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
