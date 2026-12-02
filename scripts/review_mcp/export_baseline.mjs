// 기존 REST 결과를 읽기만 하여 비교용 지문으로 내보낸다. 기존 파이프라인은 변경하지 않는다.
import { writeFileSync } from "node:fs";
import { createNotion } from "../review/notion_store.mjs";
import { digest, requireThat } from "./core.mjs";
const env = process.env;
const number = Number(env.PR_NUMBER);
requireThat(Number.isSafeInteger(number) && number > 0 && env.NOTION_REVIEW_TOKEN && env.NOTION_MEMORY_PAGE_ID && env.GITHUB_REPOSITORY, "baseline_configuration_missing");
const notion = createNotion({ token: env.NOTION_REVIEW_TOKEN, repository: env.GITHUB_REPOSITORY, memoryPageId: env.NOTION_MEMORY_PAGE_ID });
const state = await notion.readState(number);
requireThat(state?.last_successful_analysis, "baseline_analysis_missing");
const success = state.last_successful_analysis;
const record = { version: 1, transport: "rest", repository: env.GITHUB_REPOSITORY, pr: number, head: success.head,
  // 기존 기록에는 실제 모델 입력과 전체 설정이 없어 동등 비교를 주장하지 않는다.
  settings_hash: null, input_hash: null, report_hash: null, output_hash: digest(success.output),
  findings: success.findings?.length ?? null, published: state.last_attempt?.published === true,
  usage: success.usage, duration_ms: null, limitations: ["Historical REST state has no exact input/settings fingerprint."] };
requireThat(process.argv[2], "output_file_required");
writeFileSync(process.argv[2], JSON.stringify(record, null, 2), { mode: 0o600 });
