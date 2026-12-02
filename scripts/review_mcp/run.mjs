// 기존 워크플로와 분리된 PR 실행 진입점. 인증·MCP는 이 프로세스만 소유한다.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGitHub, createRepoReader } from "../review/github.mjs";
import { createCodexReviewer } from "../review/codex_engine.mjs";
import { createOpenAIReviewer, REASONING_EFFORTS } from "../review/openai_engine.mjs";
import { runPr } from "../review/pipeline.mjs";
import { DEFAULT_INPUT_BUDGET } from "../review/context.mjs";
import { createSecretStore, createTokenProvider } from "./auth.mjs";
import { createMcpClient } from "./client.mjs";
import { configuration, digest, McpError, notionId, requireThat } from "./core.mjs";
import { createMcpStore, verifyIsolation } from "./store.mjs";
import { comparisonRecord } from "./compare.mjs";
import { runSmoke } from "./smoke.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const positive = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
export function reviewConfig(env, repository, number) {
  const effort = (value, fallback) => REASONING_EFFORTS.includes(value) ? value : fallback;
  const provider = env.REVIEW_PROVIDER || "codex";
  requireThat(["codex", "openai"].includes(provider), "invalid_review_provider");
  return { repository, prNumber: number, eventName: env.GITHUB_EVENT_NAME ?? "workflow_dispatch", eventAction: "",
    step: "analyze", force: env.FORCE === "true", dryRun: false, verifyModel: false,
    llmEnabled: env.NOTION_MCP_LLM_ENABLED === "true", provider, model: env.REVIEW_MODEL || "gpt-6-sol",
    effort: { full: effort(env.REVIEW_EFFORT_FULL, "medium"), incremental: effort(env.REVIEW_EFFORT_INCREMENTAL, "low") },
    maxOutputTokens: { full: positive(env.REVIEW_MAX_OUTPUT_TOKENS_FULL, 32_000), incremental: positive(env.REVIEW_MAX_OUTPUT_TOKENS_INCREMENTAL, 25_000) },
    inputBudget: positive(env.REVIEW_INPUT_BUDGET_BYTES, DEFAULT_INPUT_BUDGET), ciWaitSeconds: 600, actorAllowed: true };
}
export function eligible(pr, repository) {
  return pr.base?.ref === "develop" && pr.head?.repo?.full_name === repository && pr.user?.login !== "dependabot[bot]" &&
    pr.labels?.some((label) => label.name === "mcp-pilot");
}
export async function execute({ deps, pr, inputs = [], usage = [] }) {
  const original = deps.reviewer;
  if (original) deps.reviewer = { async review(request) {
    requireThat(!deps.notion.failures.length, "mcp_context_read_failed");
    inputs.push(digest(request)); return original.review(request);
  } };
  deps.ledger = (entry) => usage.push(entry);
  const result = await runPr(deps);
  if (pr.merged_at && !deps.notion.failures.length) {
    await runPr({ ...deps, reviewer: null, config: { ...deps.config, step: "cards" } });
  }
  requireThat(!deps.notion.failures.length, "mcp_store_operations_failed");
  if (result.action === "analyzed") requireThat(result.published && !["failed", "partial"].includes(result.ai_status), "analysis_or_publish_failed");
  return result;
}
export async function main(env = process.env) {
  const task = env.MCP_TASK || "analyze";
  requireThat(["inspect", "smoke", "analyze"].includes(task), "invalid_mcp_task");
  const config = configuration(env);
  if (task === "analyze") requireThat(config.enabled, "mcp_pipeline_disabled");
  const store = createSecretStore({ resource: env.NOTION_MCP_SECRET_RESOURCE });
  await store.assertWritable();
  const client = createMcpClient({ tokens: createTokenProvider({ store }), audit: (entry) => console.log(`MCP_CALL ${JSON.stringify(entry)}`) });
  const catalog = await client.discover();
  const out = resolve(ROOT, "reports/mcp"); mkdirSync(out, { recursive: true });
  // 상세 스키마는 로컬에만 남기고 CI artifact에는 지문만 공개한다.
  if (task === "inspect") {
    writeFileSync(join(out, "tool-contract.json"), JSON.stringify(catalog, null, 2));
    console.log(`MCP_CONTRACT_SHA256 ${catalog.hash}`);
    await verifyIsolation(client, config);
    return;
  }
  requireThat(config.contractHash === catalog.hash, "mcp_contract_not_reviewed_or_changed");
  if (task === "smoke") {
    const sandbox = { ...config, sandboxMode: true, ids: { ...config.ids } };
    for (const role of ["PR_DATABASE", "CARD_DATABASE", "MEMORY_PAGE", "STATE_DATABASE"]) {
      sandbox.ids[role] = notionId(env[`NOTION_MCP_SMOKE_${role}_ID`]);
      requireThat(!Object.values(config.ids).includes(sandbox.ids[role]) && !config.protectedIds.includes(sandbox.ids[role]), "smoke_destination_not_separate");
    }
    requireThat(new Set(Object.values(sandbox.ids)).size === 6, "duplicate_smoke_destination");
    const sources = await verifyIsolation(client, sandbox);
    const evidence = await runSmoke({ client, config: sandbox, sources, journal: store });
    writeFileSync(join(out, "smoke.json"), JSON.stringify({ ...evidence, contract_hash: catalog.hash }, null, 2));
    return;
  }
  const sources = await verifyIsolation(client, config);
  requireThat(config.verifiedHash === catalog.hash, "mcp_smoke_not_verified");
  const number = Number(env.PR_NUMBER);
  requireThat(Number.isSafeInteger(number) && number > 0, "invalid_pr_number");
  const github = createGitHub({ repository: config.repository, token: env.GITHUB_TOKEN });
  const pr = await github.pull(number);
  requireThat(eligible(pr, config.repository), "pr_not_in_mcp_pilot");
  const review = reviewConfig(env, config.repository, number);
  if (env.GITHUB_EVENT_PATH) review.eventAction = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).action ?? "";
  // 한 실행의 head는 고정하고, 실행 도중 바뀌면 쓰기 전에 거절한다.
  const originalPull = github.pull;
  github.pull = async (n) => {
    const current = await originalPull(n);
    requireThat(current.head.sha === pr.head.sha, "pr_head_changed"); return current;
  };
  let reviewer = null;
  if (review.llmEnabled && !pr.draft && pr.state === "open") {
    if (review.provider === "openai") {
      requireThat(env.OPENAI_API_KEY, "model_auth_missing"); reviewer = createOpenAIReviewer({ apiKey: env.OPENAI_API_KEY });
    } else {
      requireThat(env.CODEX_HOME && existsSync(join(env.CODEX_HOME, "auth.json")), "model_auth_missing");
      reviewer = createCodexReviewer({ codexHome: env.CODEX_HOME });
    }
  }
  const notion = createMcpStore({ client, config, sources, journal: store });
  const publish = notion.publishPr;
  notion.publishPr = async (args) => { await github.pull(number); return publish(args); };
  const texts = { system: readFileSync(join(ROOT, "scripts/review/prompts/system.md"), "utf8"),
    baseline: readFileSync(join(ROOT, "docs/review-baseline.md"), "utf8"), architecture: readFileSync(join(ROOT, "docs/architecture.md"), "utf8") };
  const inputs = [], usage = [], started = Date.now(); let result;
  try {
    result = await execute({ pr, inputs, usage, deps: { config: review, github, notion, reviewer, texts,
      repo: createRepoReader(ROOT), now: () => new Date(),
      // 비교 실행은 같은 PR·SHA에 같은 경계 nonce를 사용한다.
      nonce: () => digest([config.repository, number, pr.head.sha]).slice(0, 12),
      log: () => {}, warn: () => {}, summary: () => {} } });
  } finally {
    const record = comparisonRecord({ config: review, pr, inputs, result, usage, metrics: client.metrics,
      failures: notion.failures, durationMs: Date.now() - started, contractHash: catalog.hash });
    writeFileSync(join(out, "comparison.json"), JSON.stringify(record, null, 2));
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY,
      `\n### Notion MCP 독립 비교\n- PR #${number} · ${pr.head.sha.slice(0, 7)}\n- 결과: ${record.result} · 기록: ${record.published}\n- MCP 요청: ${client.metrics.requests} · 재시도: ${client.metrics.retries}\n`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error instanceof McpError ? error.code : "mcp_pipeline_failed"); process.exitCode = 1; });
}
