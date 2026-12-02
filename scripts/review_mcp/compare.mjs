// 비교 산출물에는 원문 대신 조건·입출력 지문과 집계만 담는다.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { digest, requireThat } from "./core.mjs";

export function comparisonRecord({ config, pr, inputs, result, usage, metrics, failures, durationMs, contractHash }) {
  const settings = { provider: config.provider, model: config.model, effort: config.effort, inputBudget: config.inputBudget,
    maxOutputTokens: config.maxOutputTokens };
  return { version: 1, transport: "mcp", repository: config.repository, pr: pr.number, head: pr.head.sha,
    settings_hash: digest(settings), input_hash: inputs.length ? digest(inputs) : null, contract_hash: contractHash,
    result: result?.action ?? "failed", ai_status: result?.ai_status ?? null, published: Boolean(result?.published),
    report_hash: result?.report ? digest(result.report) : null,
    output_hash: result?.state?.last_successful_analysis?.output ? digest(result.state.last_successful_analysis.output) : null,
    findings: result?.state?.last_successful_analysis?.findings?.length ?? null,
    usage: usage.map(({ input_tokens, cached_tokens, output_tokens, reasoning_tokens, retries, purpose, result: outcome }) =>
      ({ input_tokens, cached_tokens, output_tokens, reasoning_tokens, retries, purpose, outcome })),
    mcp: { ...metrics }, duration_ms: durationMs, failures: [...failures] };
}
export function compare(left, right) {
  requireThat(left.version === 1 && right.version === 1, "unsupported_comparison_version");
  const sameChange = ["repository", "pr", "head"].every((key) => left[key] === right[key]);
  const sameSettings = sameChange && left.settings_hash === right.settings_hash;
  const sameInput = sameSettings && Boolean(left.input_hash) && left.input_hash === right.input_hash;
  return { same_change: sameChange, same_settings: sameSettings, same_input: sameInput,
    comparable: sameInput, output_equal: sameInput && Boolean(left.output_hash) ? left.output_hash === right.output_hash : null,
    both_published: left.published && right.published,
    duration_delta_ms: sameInput ? right.duration_ms - left.duration_ms : null,
    warning: sameInput ? "Separate model calls can produce different outputs." : "Inputs or settings differ; do not attribute the difference to MCP." };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [a, b] = process.argv.slice(2);
  requireThat(a && b, "two_comparison_files_required");
  console.log(JSON.stringify(compare(JSON.parse(readFileSync(a)), JSON.parse(readFileSync(b))), null, 2));
}
