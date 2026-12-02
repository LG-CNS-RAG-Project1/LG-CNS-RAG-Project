// OAuth 메타데이터 검증·토큰 갱신. 회전한 토큰의 영속 저장을 마친 뒤에만 사용한다.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { MCP_URL, McpError, requireThat } from "./core.mjs";

const ORIGIN = new URL(MCP_URL).origin;
export async function jsonRequest(url, options = {}, fetchImpl = fetch) {
  let response;
  try { response = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(30_000) }); }
  catch { throw new McpError("auth_transport_error"); }
  requireThat(response.ok, `auth_http_${response.status}`);
  try { return await response.json(); } catch { throw new McpError("auth_invalid_json"); }
}
export async function discoverOAuth(fetchImpl = fetch) {
  const resource = await jsonRequest(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`, {}, fetchImpl);
  requireThat(resource.resource === MCP_URL && resource.authorization_servers?.includes(ORIGIN), "oauth_resource_mismatch");
  const metadata = await jsonRequest(`${ORIGIN}/.well-known/oauth-authorization-server`, {}, fetchImpl);
  requireThat(metadata.issuer === ORIGIN && metadata.code_challenge_methods_supported?.includes("S256"), "oauth_issuer_mismatch");
  for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
    requireThat(typeof metadata[key] === "string" && new URL(metadata[key]).origin === ORIGIN, "oauth_endpoint_mismatch");
  }
  return metadata;
}
export function tokenRecord(tokens, previous = {}, now = Date.now()) {
  requireThat(typeof tokens.access_token === "string" && tokens.access_token.length > 0 &&
    typeof (tokens.refresh_token ?? previous.refresh_token) === "string" &&
    String(tokens.token_type).toLowerCase() === "bearer" && Number(tokens.expires_in) > 0, "oauth_invalid_tokens");
  return { ...previous, access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? previous.refresh_token,
    expires_at: now + Number(tokens.expires_in) * 1000, workspace_id: tokens.workspace_id ?? previous.workspace_id,
    user_id: tokens.user_id ?? previous.user_id };
}
export function createSecretStore({ resource, fetchImpl = fetch, googleToken = () => {
  try { return execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  catch { throw new McpError("gcp_auth_unavailable"); }
} }) {
  requireThat(/^projects\/[a-z0-9-]+\/secrets\/[A-Za-z0-9_-]+$/.test(resource ?? ""), "invalid_secret_resource");
  async function api(path = "", method = "GET", body) {
    return jsonRequest(`https://secretmanager.googleapis.com/v1/${resource}${path}`, {
      method, headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, fetchImpl);
  }
  return {
    async assertWritable() {
      const meta = await api();
      requireThat(!meta.labels?.mcp_write_pending, "unresolved_previous_write");
    },
    async beginWrite() {
      const meta = await api();
      requireThat(!meta.labels?.mcp_write_pending && !meta.labels?.mcp_pending, "unresolved_previous_write");
      const owner = randomBytes(12).toString("hex");
      await api("?updateMask=labels", "PATCH", { etag: meta.etag, labels: { ...meta.labels, mcp_write_pending: owner } });
      return owner;
    },
    async finishWrite(owner) {
      const meta = await api();
      requireThat(meta.labels?.mcp_write_pending === owner && !meta.labels?.mcp_pending, "write_lock_changed");
      const labels = { ...meta.labels }; delete labels.mcp_write_pending;
      await api("?updateMask=labels", "PATCH", { etag: meta.etag, labels });
    },
    async load({ allowEmpty = false } = {}) {
      const meta = await api();
      requireThat(meta.etag && !meta.labels?.mcp_pending, "oauth_rotation_pending");
      const version = meta.versionAliases?.mcp_current;
      if (!version && allowEmpty) return { meta, value: null };
      requireThat(/^\d+$/.test(String(version ?? "")), "oauth_not_seeded");
      const payload = await api(`/versions/${version}:access`);
      try { return { meta, value: JSON.parse(Buffer.from(payload.payload.data, "base64").toString("utf8")) }; }
      catch { throw new McpError("oauth_secret_invalid"); }
    },
    async lock(meta) {
      requireThat(meta.etag && !meta.labels?.mcp_pending, "oauth_rotation_pending");
      return api("?updateMask=labels", "PATCH", { etag: meta.etag, labels: { ...meta.labels, mcp_pending: randomBytes(12).toString("hex") } });
    },
    async commit(locked, value) {
      requireThat(locked.etag && locked.labels?.mcp_pending, "oauth_lock_required");
      const version = await api(":addVersion", "POST", { payload: { data: Buffer.from(JSON.stringify(value)).toString("base64") } });
      const number = version.name?.split("/").at(-1);
      requireThat(/^\d+$/.test(number ?? ""), "oauth_secret_version_invalid");
      const labels = { ...locked.labels }; delete labels.mcp_pending;
      // addVersion 자체에는 CAS가 없으므로 Secret의 ETag와 current 별칭으로 커밋한다.
      const meta = await api("?updateMask=labels,version_aliases", "PATCH", {
        etag: locked.etag, labels, versionAliases: { ...locked.versionAliases, mcp_current: number },
      });
      return { meta, value };
    },
  };
}
export function createTokenProvider({ store, fetchImpl = fetch, now = Date.now }) {
  let inFlight;
  async function accessToken() {
    const saved = await store.load();
    requireThat(saved.value?.client_id && saved.value?.refresh_token, "oauth_secret_invalid");
    if (saved.value.expires_at > now() + 300_000) return saved.value.access_token;
    const metadata = await discoverOAuth(fetchImpl);
    const locked = await store.lock(saved.meta);
    // 잠금 후 실패하면 자동 해제하지 않는다. 회전 여부가 불명확한 토큰의 재사용을 막는다.
    const tokens = await jsonRequest(metadata.token_endpoint, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", resource: MCP_URL,
        client_id: saved.value.client_id, refresh_token: saved.value.refresh_token }),
    }, fetchImpl);
    const value = tokenRecord(tokens, saved.value, now());
    await store.commit(locked, value);
    return value.access_token;
  }
  return { async accessToken() {
    if (!inFlight) inFlight = accessToken().finally(() => { inFlight = null; });
    return inFlight;
  } };
}
