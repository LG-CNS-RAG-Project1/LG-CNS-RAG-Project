import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createMcpClient, readRpc } from './client.mjs';
import { createSecretStore, createTokenProvider, tokenRecord, discoverOAuth } from './auth.mjs';
import { callbackCode } from './login.mjs';
import { verifyConnection } from './verify_connection.mjs';
import { configuration, digest, McpError, MCP_URL } from './core.mjs';
import { createMcpStore, verifyIsolation } from './store.mjs';
import { blocksMarkdown, decodeState, encodeState, section } from './markdown.mjs';
import { compare } from './compare.mjs';
import { execute, eligible, reviewConfig } from './run.mjs';
import { runSmoke } from './smoke.mjs';
import { fixture, id, syntheticCatalog } from './fixtures.mjs';
import { paragraph, text, code } from '../notion/blocks.mjs';
import { createFakeGitHub, createFakeRepo, createFakeNotionApi } from '../review/fakes.mjs';
import { createNotion } from '../review/notion_store.mjs';
import { runPr } from '../review/pipeline.mjs';

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const tokens = { accessToken: async () => 'synthetic-access' };
const report = (value = '보고서') => ({ title: 'PR 시험', properties: { 'PR 번호': 42, '상태': '열림' }, blocks: [paragraph(text(value))] });
const diagram = () => ({ blocks: [code('graph TD\nA-->B', 'mermaid')], meta: { head: 'a'.repeat(40) } });

test('설정은 운영 ID와 겹치거나 보호 ID가 없으면 거부한다', () => {
  const h = fixture(), env = { GITHUB_REPOSITORY: 'o/r', NOTION_MCP_WORKSPACE_ID: id(90) };
  for (const [key, value] of Object.entries(h.config.ids)) env[`NOTION_MCP_${key}_ID`] = value;
  env.NOTION_PR_DATABASE_ID = id(91); env.NOTION_CARD_DATABASE_ID = id(92); env.NOTION_MEMORY_PAGE_ID = id(93);
  assert.equal(configuration(env).enabled, false);
  assert.throws(() => configuration({ ...env, NOTION_MCP_PR_DATABASE_ID: id(91) }), /production_destination/);
  assert.throws(() => configuration({ ...env, NOTION_CARD_DATABASE_ID: '' }), /production_ids_required/);
});

test('워크스페이스·상위 페이지·시험 영역의 실제 계층을 검증한다', async () => {
  const h = fixture();
  assert.deepEqual(await verifyIsolation(h.client, h.config), h.sources);
  await assert.rejects(verifyIsolation(h.client, { ...h.config, workspaceId: id(99) }), /workspace_mismatch/);
  await assert.rejects(verifyIsolation(h.client, { ...h.config, protectedIds: [h.config.ids.ROOT_PAGE] }), /destination_outside/);
});

test('MCP 목록 페이지를 모두 읽고 JSON/SSE를 처리하며 운영 REST를 호출하지 않는다', async () => {
  const calls = [];
  const client = createMcpClient({ tokens, fetchImpl: async (url, opts) => {
    assert.equal(url, MCP_URL); calls.push(JSON.parse(opts.body));
    const body = calls.at(-1);
    assert.equal(opts.headers['MCP-Protocol-Version'], '2026-07-28');
    if (body.method === 'tools/list') return json({ jsonrpc: '2.0', id: body.id, result: body.params.cursor ? { tools: syntheticCatalog.slice(3) } : { tools: syntheticCatalog.slice(0, 3), nextCursor: 'p2' } });
    assert.equal(opts.headers['Mcp-Name'], body.params.name);
    return new Response(`: ping\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  } });
  assert.match((await client.discover()).hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(await client.call('notion-get-self', {}), { ok: true });
  await assert.rejects(client.call('notion-delete-pages', {}), /tool_not_allowed/);
  assert.equal(calls.length, 3);
});

test('조회만 일시 오류를 재시도하고 쓰기·인증 오류는 재시도하지 않는다', async () => {
  let count = 0;
  const client = createMcpClient({ tokens, sleep: async () => {}, fetchImpl: async (_, opts) => {
    const body = JSON.parse(opts.body);
    if (body.method === 'tools/list') return json({ jsonrpc: '2.0', id: body.id, result: { tools: syntheticCatalog } });
    count++; return json({}, 503);
  } });
  await client.discover();
  await assert.rejects(client.call('notion-fetch', { id: id(1) }), /mcp_server_error/); assert.equal(count, 3);
  count = 0;
  await assert.rejects(client.call('notion-create-pages', {}), /write_outcome_unknown/); assert.equal(count, 1);
  const denied = createMcpClient({ tokens, fetchImpl: async () => json({}, 401) });
  await assert.rejects(denied.discover(), /reauthorization/);
});

test('도구 오류·부분 반영 경고·비동기 실패는 성공으로 처리하지 않는다', async () => {
  let result = { isError: true, content: [] };
  const client = createMcpClient({ tokens, sleep: async () => {}, fetchImpl: async (_, opts) => {
    const body = JSON.parse(opts.body);
    return json({ jsonrpc: '2.0', id: body.id, result: body.method === 'tools/list' ? { tools: syntheticCatalog } : result });
  } });
  await client.discover();
  await assert.rejects(client.call('notion-fetch', {}), /mcp_tool_error/);
  result = { structuredContent: { warnings: [{ code: 'no_match' }] } };
  await assert.rejects(client.call('notion-update-page', {}), /partial_result/);
  result = { structuredContent: { object: 'async_task', id: 'task1', status: 'failed' } };
  await assert.rejects(client.call('notion-update-page', {}), /async_failed/);
});

test('잘린 SSE와 다른 RPC ID를 성공으로 처리하지 않는다', async () => {
  await assert.rejects(readRpc(json({ jsonrpc: '2.0', id: 2, result: {} }), 1), /invalid_mcp_response/);
  await assert.rejects(readRpc(new Response('data: {}\n', { headers: { 'content-type': 'text/event-stream' } }), 1), /incomplete_mcp_stream/);
});

test('초기 생성·갱신·재실행은 같은 페이지를 유지하고 사람 메모와 그림을 보존한다', async () => {
  const h = fixture(), store = createMcpStore(h);
  const first = await store.publishPr({ prNumber: 42, report: report(), makeDiagram: diagram });
  const page = h.pages.get(first.page_id); page.content += '\n사람의 중요한 메모'; page.properties['리더 봄'] = true;
  const originalDiagram = section(page.content, 'DIAGRAM');
  await store.publishPr({ prNumber: 42, report: report('수정'), makeDiagram: () => { throw new Error('그림 재생성 금지'); } });
  const writes = h.calls.filter((c) => c.name === 'notion-create-pages').length;
  await store.publishPr({ prNumber: 42, report: report('수정'), makeDiagram: diagram });
  assert.equal(h.calls.filter((c) => c.name === 'notion-create-pages').length, writes);
  assert.equal(section(page.content, 'DIAGRAM'), originalDiagram);
  assert.ok(page.content.endsWith('사람의 중요한 메모')); assert.equal(page.properties['리더 봄'], true);
  assert.equal(h.journal.pending, false);
});

test('생성 성공 후 응답이 끊겨도 재조회로 복구하고 복구 불명은 영속 잠금을 남긴다', async () => {
  const h = fixture(); h.setFault((name, _, phase) => name === 'notion-create-pages' && phase === 'after' ? new McpError('write_outcome_unknown') : null);
  const store = createMcpStore(h);
  await store.publishPr({ prNumber: 42, report: report(), makeDiagram: diagram });
  assert.equal(h.pages.size, 1); assert.equal(h.journal.pending, false);
  const other = fixture(); other.setFault((name) => name === 'notion-create-pages' ? new McpError('write_outcome_unknown') : null);
  await assert.rejects(createMcpStore(other).publishPr({ prNumber: 42, report: report() }), /write_outcome_unknown/);
  assert.equal(other.journal.pending, true);
  await assert.rejects(createMcpStore(other).publishPr({ prNumber: 42, report: report() }), /unresolved_previous_write/);
});

test('조회 결과 잘림·필터 무시·중복은 기록 전 차단한다', async () => {
  for (const data of [{ results: [], has_more: true }, { results: [{ '저장소': 'evil', 'MCP 키': 'pr:42' }], has_more: false },
    { results: [1, 2].map((n) => ({ id: id(100 + n), '저장소': 'o/r', 'MCP 키': 'pr:42' })), has_more: false }]) {
    const h = fixture(); h.setRows(data);
    await assert.rejects(createMcpStore(h).publishPr({ prNumber: 42, report: report() }));
    assert.equal(h.calls.some((c) => c.name === 'notion-create-pages'), false);
  }
});

test('긴 상태 JSON은 Unicode·개행을 보존하고 훼손된 조각을 거부한다', () => {
  const value = { data: '한글🙂\n```\n'.repeat(8000), seq: 2 };
  const encoded = encodeState(value);
  assert.deepEqual(decodeState(encoded), value);
  assert.throws(() => decodeState(encoded.replace('"part":1', '"part":9')), /invalid_state_chunks/);
  assert.throws(() => decodeState(encoded.replace('sha256:', 'broken:')), /state_hash_mismatch/);
  assert.throws(() => blocksMarkdown([{ type: 'unknown' }]), /unsupported/);
});

test('시험 실행은 실제 저장 어댑터의 상태·카드 리비전·닫힘 시나리오를 통과한다', async () => {
  const h = fixture();
  assert.equal((await runSmoke(h)).passed, true);
  assert.equal((await runSmoke(h)).passed, true);
  assert.equal(h.pages.size, 4);
});

test('OAuth callback은 state·만료·issuer·호스트를 검증한다', () => {
  const args = { state: 'good', redirectUri: 'http://127.0.0.1:8768/callback', expiresAt: 100, now: 1 };
  assert.equal(callbackCode('/callback?state=good&code=c', args), 'c');
  for (const url of ['/callback?state=bad&code=c', '/callback?state=good&code=c&iss=https://evil.test', 'https://evil.test/callback?state=good&code=c']) assert.throws(() => callbackCode(url, args));
  assert.throws(() => callbackCode('/callback?state=good&code=c', { ...args, now: 101 }));
});

test('OAuth 갱신은 한 번만 수행하고 저장 실패 뒤 새 토큰을 사용하지 않는다', async () => {
  let locked = 0, committed = null, loaded = { meta: { etag: 'v1' }, value: { client_id: 'c', refresh_token: 'old', expires_at: 0 } };
  const store = { load: async () => loaded, lock: async () => { locked++; return {}; }, commit: async (_, value) => { committed = value; loaded = { meta: {}, value }; } };
  const fetchImpl = async (url) => {
    if (url.includes('oauth-protected')) {
      assert.equal(url, 'https://mcp.notion.com/.well-known/oauth-protected-resource/mcp');
      return json({ resource: MCP_URL, authorization_servers: ['https://mcp.notion.com'] });
    }
    if (url.includes('oauth-authorization')) {
      return json({ issuer: 'https://mcp.notion.com', code_challenge_methods_supported: ['S256'],
        token_endpoint: 'https://mcp.notion.com/token', authorization_endpoint: 'https://mcp.notion.com/authorize',
        registration_endpoint: 'https://mcp.notion.com/register' });
    }
    return json({ access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600 });
  };
  const provider = createTokenProvider({ store, fetchImpl, now: () => 1000 });
  assert.deepEqual(await Promise.all([provider.accessToken(), provider.accessToken()]), ['new-access', 'new-access']);
  assert.equal(locked, 1); assert.equal(committed.refresh_token, 'new-refresh');
  loaded.value.expires_at = 0;
  store.commit = async () => { throw new McpError('persist_failed'); };
  await assert.rejects(provider.accessToken(), /persist_failed/);
  assert.throws(() => tokenRecord({ access_token: 'x', token_type: 'Bearer' }), /invalid_tokens/);
  await assert.rejects(discoverOAuth(async () => json({ resource: 'https://evil.test', authorization_servers: [] })), /resource_mismatch/);
});

test('실서버 검증 진입점은 프로젝트를 읽고 새 비공개 페이지만 수정한 뒤 재조회한다', async () => {
  const projectId = 'a'.repeat(32), testId = 'b'.repeat(32), workspaceId = 'c'.repeat(32);
  let content, writeEnabled = true;
  const client = {
    discover: async () => ({ hash: 'test-contract' }),
    metrics: { requests: 6 },
    async call(name, args) {
      switch (name) {
        case 'notion-get-self': return { workspace: { id: workspaceId } };
        case 'notion-fetch':
          if (args.id === projectId) return { url: `https://www.notion.so/IdeaLens-${projectId}`, text: 'IdeaLens' };
          assert.equal(args.id, testId);
          return { text: content };
        case 'notion-create-pages':
          assert.ok(writeEnabled);
          assert.equal(args.parent, undefined);
          content = args.pages[0].content;
          return { pages: [{ id: testId }] };
        case 'notion-update-page':
          assert.equal(args.page_id, testId);
          assert.equal(args.content_updates[0].old_str, content);
          content = args.content_updates[0].new_str;
          return {};
        default: assert.fail(name);
      }
    },
  };
  const result = await verifyConnection(client, projectId, workspaceId);
  assert.equal(result.test_page_url, `https://www.notion.so/${testId}`);
  assert.ok(result.passed);
  writeEnabled = false;
  await assert.rejects(verifyConnection(client, projectId, projectId), /oauth_workspace_mismatch/);
});

test('Secret Manager는 ETag 잠금 뒤 새 버전을 만들고 별칭을 조건부 갱신한다', async () => {
  const requests = [];
  const store = createSecretStore({ resource: 'projects/project-id/secrets/notion-mcp', googleToken: () => 'g', fetchImpl: async (url, options) => {
    requests.push({ url, ...options, body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith(':addVersion')) return json({ name: 'projects/project-id/secrets/notion-mcp/versions/2' });
    if (options.method === 'PATCH') return json({ etag: 'v2', labels: requests.at(-1).body.labels });
    return json({ etag: 'v1', labels: {}, versionAliases: { mcp_current: '1' } });
  } });
  const lock = await store.lock({ etag: 'v1', labels: {} });
  await store.commit(lock, { access_token: 'synthetic' });
  assert.equal(requests[0].body.etag, 'v1');
  assert.ok(requests[0].body.labels.mcp_pending);
  assert.equal(requests[2].body.etag, 'v2');
  assert.equal(requests[2].body.versionAliases.mcp_current, '2');
  assert.equal(requests[2].body.labels.mcp_pending, undefined);
});

test('다른 입력·설정·SHA의 결과는 MCP 성능 비교로 판정하지 않는다', () => {
  const a = { version: 1, repository: 'o/r', pr: 42, head: 'h', settings_hash: 's', input_hash: 'i', output_hash: 'o', published: true, duration_ms: 10 };
  assert.equal(compare(a, { ...a, duration_ms: 20 }).duration_delta_ms, 10);
  assert.equal(compare(a, { ...a, input_hash: 'other' }).comparable, false);
  assert.equal(compare(a, { ...a, input_hash: null }).output_equal, null);
});

const ROOT = new URL('../../', import.meta.url);
const texts = { system: readFileSync(new URL('scripts/review/prompts/system.md', ROOT), 'utf8'), baseline: readFileSync(new URL('docs/review-baseline.md', ROOT), 'utf8'), architecture: readFileSync(new URL('docs/architecture.md', ROOT), 'utf8') };
const pr = () => ({ number: 42, state: 'open', draft: false, title: '문서 변경', user: { login: 'dev' }, body: '', head: { sha: 'a'.repeat(40), ref: 'feature/docs', repo: { full_name: 'o/r' } }, base: { ref: 'develop' }, html_url: 'https://github.com/o/r/pull/42', mergeable: true, mergeable_state: 'clean', merged_at: null, labels: [{ name: 'mcp-pilot' }] });
function depsFor(notion, current = pr()) {
  return { config: { ...reviewConfig({ REVIEW_PROVIDER: 'openai' }, 'o/r', 42), ciWaitSeconds: 0 },
    notion, github: createFakeGitHub({ pr: current, files: [{ filename: 'README.md', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n # title\n+text' }], baseSha: 'b'.repeat(40) }), repo: createFakeRepo(), texts,
    now: () => new Date('2026-12-02T00:00:00Z'), log: () => {}, warn: () => {}, summary: () => {}, ledger: () => {}, nonce: () => 'fixed' };
}
test('동일 고정 입력의 REST/MCP 파이프라인은 같은 보고서를 만들고 저장은 분리된다', async () => {
  const h = fixture(), mcp = createMcpStore(h);
  const api = createFakeNotionApi(), { dashboard, memory } = api.seedPages();
  const db = api.createDatabase(dashboard, 'PR 분석', { '이름': { title: {} } });
  const rest = createNotion({ repository: 'o/r', token: 'synthetic', dashboardPageId: dashboard, memoryPageId: memory, prDatabaseId: db.id, fetchImpl: api.fetchImpl, delayMs: 0 });
  const expected = await runPr(depsFor(rest));
  const actual = await execute({ deps: depsFor(mcp), pr: pr() });
  assert.deepEqual(actual.report, expected.report);
  assert.equal(api.rows(db.sourceId).length, 1);
  assert.equal([...h.pages.values()].filter((p) => p.parent === h.sources.PR_DATABASE).length, 1);
  assert.equal(actual.llm_calls, 0);
});

test('초안·닫힘·미병합 카드 경로는 모델을 호출하지 않는다', async () => {
  for (const extra of [{ draft: true }, { state: 'closed' }, { state: 'closed', merged_at: '2026-12-02', merge_commit_sha: 'c'.repeat(40) }]) {
    const h = fixture(), current = { ...pr(), ...extra }, deps = depsFor(createMcpStore(h), current);
    deps.reviewer = { review: () => { throw new Error('모델 호출 금지'); } };
    const result = await execute({ deps, pr: current });
    assert.equal(result.llm_calls, 0);
  }
  assert.equal(eligible(pr(), 'o/r'), true);
  assert.equal(eligible({ ...pr(), labels: [] }, 'o/r'), false);
});

test('신설 워크플로는 신뢰한 코드·별도 환경·전체 직렬화·제한 artifact만 사용한다', () => {
  const yaml = readFileSync(new URL('.github/workflows/pr-analysis-mcp.yml', ROOT), 'utf8');
  assert.match(yaml, /ref: develop/); assert.match(yaml, /persist-credentials: false/);
  assert.match(yaml, /name: pr-analysis-mcp/); assert.match(yaml, /group: pr-analysis-mcp/);
  assert.match(yaml, /contains\(github.event.pull_request.labels.\*.name, 'mcp-pilot'\)/);
  assert.doesNotMatch(yaml, /NOTION_REVIEW_TOKEN|pull_request\.head\.sha|pull-requests: write|contents: write/);
  assert.doesNotMatch(yaml, /path: reports\/\*|path: \./);
});
