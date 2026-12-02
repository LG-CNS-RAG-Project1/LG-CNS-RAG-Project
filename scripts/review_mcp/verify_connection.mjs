// 실제 공식 MCP로 프로젝트를 읽고 독립 비공개 페이지에서 쓰기·수정·재조회를 검증한다.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverOAuth } from "./auth.mjs";
import { createMcpClient } from "./client.mjs";
import { McpError, notionId, requireThat } from "./core.mjs";
import { authorizeNotion, registerNotionClient } from "./login.mjs";
import { idFromUrl, pageText } from "./store.mjs";

export async function verifyConnection(client, projectId, expectedWorkspaceId, onCreated = () => {}) {
  const catalog = await client.discover();
  const { workspace } = await client.call("notion-get-self", {});
  const workspaceId = notionId(workspace?.id);
  if (expectedWorkspaceId) {
    requireThat(workspaceId === notionId(expectedWorkspaceId), "oauth_workspace_mismatch");
  }
  const project = await client.call("notion-fetch", { id: projectId });
  requireThat(idFromUrl(project.url) === projectId && typeof (project.text ?? project.content) === "string",
    "project_readback_mismatch");

  const nonce = randomUUID();
  const before = `IdeaLens MCP created ${nonce}`;
  const after = `IdeaLens MCP verified ${nonce}`;
  // Notion의 parent 생략은 비공개 페이지 생성이다. 프로젝트에는 읽기만 요청한다.
  const created = await client.call("notion-create-pages", {
    pages: [{ properties: { title: "IdeaLens MCP 연결 검증" }, content: before }],
    allow_async: false,
  });
  requireThat(created.pages?.length === 1, "unexpected_created_pages");
  const pageId = notionId(created.pages[0].id);
  requireThat(pageId !== projectId, "unexpected_project_page_target");
  const pageUrl = `https://www.notion.so/${pageId}`;
  onCreated(pageUrl);

  const initial = pageText(await client.call("notion-fetch", { id: pageId }));
  requireThat(initial.includes(before), "create_content_readback_mismatch");
  await client.call("notion-update-page", {
    page_id: pageId,
    command: "update_content",
    content_updates: [{ old_str: before, new_str: after }],
    allow_async: false,
  });
  const updated = pageText(await client.call("notion-fetch", { id: pageId }));
  requireThat(updated.includes(after) && !updated.includes(before), "content_readback_mismatch");
  return {
    passed: true, checked_at: new Date().toISOString(), contract_hash: catalog.hash,
    project_page_id: projectId, test_page_url: pageUrl,
    steps: ["project_read", "private_page_create", "readback", "update", "update_readback"],
    requests: client.metrics.requests,
  };
}

async function main() {
  requireThat(!process.env.GITHUB_ACTIONS, "interactive_login_is_local_only");
  const projectId = notionId(process.argv[2]);
  const metadata = await discoverOAuth();
  const clientId = await registerNotionClient(metadata, "IdeaLens MCP 검증");
  const tokens = await authorizeNotion(metadata, clientId);
  requireThat(typeof tokens.access_token === "string" && tokens.access_token &&
    String(tokens.token_type).toLowerCase() === "bearer", "oauth_invalid_tokens");
  const client = createMcpClient({ tokens: { accessToken: async () => tokens.access_token } });
  const evidence = await verifyConnection(client, projectId, process.env.NOTION_MCP_WORKSPACE_ID ?? tokens.workspace_id,
    (url) => console.log(`비공개 시험 페이지: ${url}`));
  const out = new URL("../../reports/mcp/", import.meta.url);
  mkdirSync(out, { recursive: true });
  writeFileSync(new URL("connection.json", out), JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600 });
  console.log(`공식 Notion MCP 읽기·쓰기 검증 통과. 결과: ${fileURLToPath(new URL("connection.json", out))}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof McpError ? error.code : "mcp_connection_verification_failed");
    process.exitCode = 1;
  });
}
