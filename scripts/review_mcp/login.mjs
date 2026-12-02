// 로컬 루프백 OAuth 승인 후 Secret Manager에 저장한다. 토큰은 파일·출력에 남기지 않는다.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createSecretStore, discoverOAuth, jsonRequest, tokenRecord } from "./auth.mjs";
import { MCP_URL, McpError, notionId, requireThat } from "./core.mjs";

export function callbackCode(url, { state, redirectUri, expiresAt, now = Date.now() }) {
  const parsed = new URL(url, redirectUri);
  requireThat(now < expiresAt && parsed.origin === new URL(redirectUri).origin && parsed.pathname === "/callback", "oauth_callback_expired_or_invalid");
  requireThat(parsed.searchParams.get("state") === state, "oauth_state_mismatch");
  requireThat(!parsed.searchParams.has("iss") || parsed.searchParams.get("iss") === new URL(MCP_URL).origin, "oauth_callback_issuer_mismatch");
  requireThat(!parsed.searchParams.has("error") && parsed.searchParams.get("code"), "oauth_approval_missing");
  return parsed.searchParams.get("code");
}
const redirectUri = "http://127.0.0.1:8768/callback";

export async function registerNotionClient(metadata, name) {
  const registration = await jsonRequest(metadata.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: name, redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none",
    }),
  });
  requireThat(typeof registration.client_id === "string" && registration.client_id, "oauth_registration_failed");
  return registration.client_id;
}

export async function authorizeNotion(metadata, clientId) {
  const verifier = randomBytes(32).toString("base64url"), state = randomBytes(32).toString("hex");
  const expiresAt = Date.now() + 600_000;
  const url = new URL(metadata.authorization_endpoint);
  url.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    resource: MCP_URL, scope: "default", state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
  let server, timer;
  try {
    const code = await new Promise((resolve, reject) => {
      let accepted = false;
      server = createServer((req, res) => {
        try {
          requireThat(!accepted && req.method === "GET" && req.headers.host === "127.0.0.1:8768", "invalid_callback_request");
          const value = callbackCode(req.url, { state, redirectUri, expiresAt });
          accepted = true;
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
          res.end("승인 코드를 받았습니다. 터미널에서 실행 결과를 확인하세요."); resolve(value);
        } catch { res.writeHead(400); res.end("Invalid OAuth callback"); }
      });
      server.on("error", () => reject(new McpError("oauth_callback_port_unavailable")));
      server.listen(8768, "127.0.0.1", () => console.log(`브라우저에서 Notion 승인을 완료하세요:\n${url.href}`));
      timer = setTimeout(() => reject(new McpError("oauth_callback_timeout")), 600_000);
    });
    return await jsonRequest(metadata.token_endpoint, { method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "authorization_code", resource: MCP_URL, code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier }) });
  } finally { clearTimeout(timer); server?.close(); }
}

export async function login(env = process.env) {
  requireThat(!env.GITHUB_ACTIONS, "interactive_login_is_local_only");
  const workspace = notionId(env.NOTION_MCP_WORKSPACE_ID);
  const store = createSecretStore({ resource: env.NOTION_MCP_SECRET_RESOURCE });
  const saved = await store.load({ allowEmpty: true });
  const metadata = await discoverOAuth();
  const clientId = saved.value?.client_id ?? await registerNotionClient(metadata, "IdeaLens PR MCP");
  // 등록 ID도 먼저 저장해 승인 취소·프로세스 중단 뒤 같은 등록을 재사용한다.
  const registrationLock = await store.lock(saved.meta);
  const registered = await store.commit(registrationLock, { ...saved.value, client_id: clientId });
  const tokens = await authorizeNotion(metadata, clientId);
  requireThat(notionId(tokens.workspace_id) === workspace, "oauth_workspace_mismatch");
  const value = tokenRecord(tokens, { client_id: clientId });
  const locked = await store.lock(registered.meta);
  await store.commit(locked, value);
  console.log("Notion MCP OAuth 자격증명을 Secret Manager에 저장했습니다.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  login().catch((error) => { console.error(error instanceof McpError ? error.code : "oauth_login_failed"); process.exitCode = 1; });
}
