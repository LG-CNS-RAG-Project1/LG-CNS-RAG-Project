// 네트워크·모델 없이 로컬 커밋의 실제 변경을 두 저장 경로로 처리하는 재현 데모.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeGitHub, createFakeNotionApi } from '../review/fakes.mjs';
import { createRepoReader } from '../review/github.mjs';
import { createNotion } from '../review/notion_store.mjs';
import { runPr } from '../review/pipeline.mjs';
import { paragraph, text } from '../notion/blocks.mjs';
import { blocksMarkdown, section } from './markdown.mjs';
import { fixture } from './fixtures.mjs';
import { createMcpStore } from './store.mjs';
import { reviewConfig, execute } from './run.mjs';
import { digest, McpError } from './core.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16_000_000 }).trim();
const head = git('rev-parse', 'HEAD'), base = git('rev-parse', 'HEAD^');
const commitSubject = git('show', '-s', '--format=%s', head);
const repository = 'LG-CNS-RAG-Project1/LG-CNS-RAG-Project';
const files = git('diff', '--numstat', base, head).split('\n').filter(Boolean).map((line) => {
  const [additions, deletions, filename] = line.split('\t');
  const raw = git('diff', '--no-ext-diff', '--unified=3', base, head, '--', filename);
  const start = raw.indexOf('@@');
  return { filename, status: 'modified', additions: Number(additions) || 0, deletions: Number(deletions) || 0, patch: start >= 0 ? raw.slice(start) : '' };
});
const pr = { number: 1, state: 'open', draft: false, title: `오프라인 재현: ${commitSubject}`, body: '',
  user: { login: 'offline-demo' }, head: { sha: head, ref: 'feature/offline-demo', repo: { full_name: repository } },
  base: { ref: 'develop' }, html_url: `https://github.com/${repository}/commit/${head}`, mergeable: true, mergeable_state: 'clean', merged_at: null };
const texts = { system: readFileSync(join(root, 'scripts/review/prompts/system.md'), 'utf8'), baseline: readFileSync(join(root, 'docs/review-baseline.md'), 'utf8'), architecture: readFileSync(join(root, 'docs/architecture.md'), 'utf8') };
const github = createFakeGitHub({ pr, files, baseSha: base, ci: 'none' });
const repo = { ...createRepoReader(root), conflict: () => ({ state: 'unknown', tree: head, files: [] }) };
const config = { ...reviewConfig({ REVIEW_PROVIDER: 'openai' }, repository, 1), ciWaitSeconds: 0 };
const deps = (notion) => ({ config, github, repo, texts, notion, reviewer: null, now: () => new Date('2026-12-02T00:00:00Z'),
  nonce: () => 'offline-fixed', log: () => {}, warn: () => {}, summary: () => {}, ledger: () => {} });
const h = fixture(); h.config.repository = repository;
const mcp = createMcpStore(h);
const api = createFakeNotionApi(), { dashboard, memory } = api.seedPages();
const database = api.createDatabase(dashboard, 'PR 분석', { '이름': { title: {} } });
const rest = createNotion({ repository, token: 'synthetic-only', dashboardPageId: dashboard, memoryPageId: memory, prDatabaseId: database.id, fetchImpl: api.fetchImpl, delayMs: 0 });
let networkCalls = 0;
const savedFetch = globalThis.fetch;
globalThis.fetch = async () => { networkCalls++; throw new Error('Offline demo forbids all network access'); };
try {
  const baseline = await runPr(deps(rest));
  const candidate = await execute({ deps: deps(mcp), pr });
  assert.deepEqual(candidate.report, baseline.report);
  const page = h.pages.get(candidate.published.page_id);
  const originalDiagram = section(page.content, 'DIAGRAM');
  const memo = '사람 메모: 이 문장은 자동 갱신 뒤에도 유지되어야 합니다.';
  page.content += `\n\n${memo}`;
  page.properties['리더 봄'] = true;
  const updated = { ...candidate.report, blocks: [...candidate.report.blocks, paragraph(text('MCP 재실행 보존 검증 완료'))] };
  for (let i = 0; i < 10; i++) await mcp.publishPr({ prNumber: 1, report: updated, makeDiagram: () => { throw new Error('Diagram must not regenerate'); } });
  assert.equal(section(page.content, 'DIAGRAM'), originalDiagram);
  assert.ok(page.content.includes(memo)); assert.equal(page.properties['리더 봄'], true);
  const reportPages = [...h.pages.values()].filter((p) => p.parent === h.sources.PR_DATABASE);
  assert.equal(reportPages.length, 1);
  // 응답 유실은 내용 교체만 시험한다. 속성 갱신 전에 장애 주입을 해제한다.
  let injected = false;
  h.setFault((name, args, phase) => {
    if (!injected && name === 'notion-update-page' && args.command === 'update_content' && phase === 'after') {
      injected = true; return new McpError('write_outcome_unknown');
    }
    return null;
  });
  await mcp.publishPr({ prNumber: 1, report: { ...updated, blocks: [...updated.blocks, paragraph(text('응답 유실 후 재조회 복구 완료'))] } });
  assert.equal(networkCalls, 0);
  const evidence = { mode: 'offline-synthetic-notion', repository, head, base, files: files.map((f) => f.filename),
    report_equal: true, report_sha256: digest(candidate.report), repeated_updates: 10, pr_pages: reportPages.length,
    diagram_preserved: true, human_memo_preserved: true, human_property_preserved: true,
    lost_write_response_recovered: injected && !h.journal.pending,
    model_calls: baseline.llm_calls + candidate.llm_calls, external_network_calls: networkCalls,
    live_notion_verified: false, cloud_resources_created: 0 };
  const out = resolve(root, 'reports/mcp-demo'); mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
  writeFileSync(join(out, 'report.md'), `# Notion MCP 독립 파이프라인 — 무과금 검증 결과\n\n` +
    `**동일 보고서 생성, 10회 갱신 후 PR 페이지 1개·최초 그림·사람 메모 보존에 성공했습니다.**\n\n` +
    `로컬 커밋 \`${head}\`의 실제 변경 파일 ${files.length}개를 프로젝트의 PR 분석 코드로 처리했습니다. GitHub 이벤트와 Notion 서버는 합성 데이터이며, 모델은 호출하지 않았습니다. 실제 Notion 연결이나 AI 분석 품질을 검증한 결과는 아닙니다.\n\n` +
    `| 검증 항목 | 결과 |\n|---|---|\n| REST/MCP 분석 보고서 | 동일 |\n| MCP 보고서 갱신 | 10회 |\n| PR 페이지 | 1개 유지 |\n| 최초 그림·사람 메모·체크 속성 | 보존 |\n| 쓰기 응답 유실 | 재조회로 복구 |\n| 외부 네트워크·모델 호출 | 0회 |\n| 신규 클라우드 리소스 | 0개 |\n\n` +
    `재현: \`node scripts/review_mcp/demo.mjs\`\n\n` +
    `## 대상 변경\n\n${files.map((f) => `- ${f.filename}: +${f.additions} / -${f.deletions}`).join('\n')}\n\n` +
    `## 생성된 보고서 예시\n\n아래는 오프라인 규칙 검사 결과입니다. CI·충돌 상태는 미확인, AI 분석은 꺼짐으로 표시됩니다.\n\n${blocksMarkdown(candidate.report.blocks)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
  console.log(`결과: ${join(out, 'report.md')}`);
} finally { globalThis.fetch = savedFetch; }
