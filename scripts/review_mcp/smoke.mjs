// 전용 시험 DB에서 실제 MCP 저장 계약을 확인한다. 모델·GitHub·기존 REST를 호출하지 않는다.
import { paragraph, text, code } from "../notion/blocks.mjs";
import { createMcpStore } from "./store.mjs";
import { digest, requireThat } from "./core.mjs";
import { LABELS } from "../review/labels.mjs";

export async function runSmoke({ client, config, sources, journal }) {
  requireThat(config.sandboxMode, "smoke_requires_sandbox");
  const store = createMcpStore({ client, config, sources, journal });
  const prNumber = 1;
  const makeDiagram = () => ({ blocks: [code("graph TD\nA-->B", "mermaid")], meta: { head: "smoke" } });
  const report = { title: "MCP 연결 시험", properties: { "PR 번호": prNumber, "상태": LABELS.prState.open }, blocks: [paragraph(text("고정 결과 첫 번째"))] };
  const first = await store.publishPr({ prNumber, report, makeDiagram });
  const updated = { ...report, blocks: [paragraph(text("고정 결과 두 번째"))] };
  const second = await store.publishPr({ prNumber, report: updated, makeDiagram });
  const third = await store.publishPr({ prNumber, report: updated, makeDiagram });
  requireThat(first.page_id === second.page_id && second.page_id === third.page_id, "smoke_duplicate_page");
  const previous = await store.readState(prNumber);
  const state = { v: 1, repo: config.repository, pr: prNumber, seq: (previous?.seq ?? 0) + 1, payload: "한글🙂\n".repeat(7000) };
  await store.saveState(prNumber, state);
  requireThat(digest(await store.readState(prNumber)) === digest(state), "smoke_state_mismatch");
  await store.saveOps({ cooldown_until: null });
  requireThat((await store.readOps()).cooldown_until === null, "smoke_ops_mismatch");
  const cards = await store.readCards(), revision = cards.smoke?.revision ?? 0;
  const card = { tag: "smoke", scope: ["MCP 시험"], contracts: { readback: "기록 후 재조회" }, evidence: { readback: "scripts/review_mcp/smoke.mjs" },
    revision: revision + 1, base_sha: "a".repeat(40), prs: "1", records: "smoke", keywords: "MCP" };
  requireThat(await store.writeCard("smoke", card, revision), "smoke_card_write_failed");
  requireThat((await store.readCards()).smoke.revision === revision + 1, "smoke_card_read_failed");
  requireThat(!await store.writeCard("smoke", card, revision), "smoke_stale_revision_accepted");
  await store.markStatus(prNumber, LABELS.prState.closed);
  return { passed: true, scenarios: ["create", "update", "repeat", "preserve_unmanaged_content", "long_state", "ops", "card_revision", "close"],
    configuration_hash: digest({ ids: config.ids, sources }), metrics: { ...client.metrics }, checked_at: new Date().toISOString() };
}
