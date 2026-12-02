// 전용 Notion 영역만 쓰는 MCP 저장기. REST 저장기와 같은 업무 인터페이스를 제공한다.
import { cardFromFields, cardToFields } from "../review/cards.mjs";
import { LABELS } from "../review/labels.mjs";
import { McpError, digest, notionId, requireThat } from "./core.mjs";
import { blocksMarkdown, decodeState, encodeState, managed, section } from "./markdown.mjs";

export function idFromUrl(value) {
  const match = String(value ?? "").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})(?:[?#/}]|$)/i);
  requireThat(match, "missing_notion_object_id");
  return notionId(match[1]);
}
export function pageText(result) {
  requireThat(!result.truncated && !result.unknown_block_count, "truncated_page");
  const text = result.text ?? result.content;
  requireThat(typeof text === "string" && !/<unknown\b/.test(text), "unreadable_page");
  return text;
}
function pageBody(result) {
  const text = pageText(result);
  return /<content>\n?([^]*?)\n?<\/content>/.exec(text)?.[1] ?? text;
}
function ancestors(result) {
  const text = pageText(result);
  const path = /<ancestor-path>([^]*?)<\/ancestor-path>/.exec(text)?.[1] ?? JSON.stringify(result.path ?? []);
  return [...path.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}/gi)].map((m) => notionId(m[0]));
}
function pageProperties(result) {
  if (result.properties) return result.properties;
  const raw = /<properties>\n?([^]*?)\n?<\/properties>/.exec(pageText(result))?.[1];
  requireThat(raw, "missing_page_properties");
  try { return JSON.parse(raw); } catch { throw new McpError("invalid_page_properties"); }
}
export async function verifyIsolation(client, config) {
  const { ids, protectedIds, repository } = config;
  const identity = await client.call("notion-get-self", {});
  requireThat(notionId(identity.workspace?.id) === config.workspaceId, "workspace_mismatch");
  const root = await client.call("notion-fetch", { id: ids.ROOT_PAGE });
  requireThat(pageBody(root).includes(`IdeaLens MCP isolated workspace: ${repository}`), "isolated_root_marker_missing");
  requireThat(!ancestors(root).some((id) => protectedIds.includes(id)), "production_ancestor_forbidden");
  const sources = {};
  for (const [role, id] of Object.entries(ids)) {
    if (role === "ROOT_PAGE") continue;
    const fetched = await client.call("notion-fetch", { id });
    const path = ancestors(fetched);
    requireThat(path.includes(ids.ROOT_PAGE) && !path.some((item) => protectedIds.includes(item)), "destination_outside_isolated_root");
    if (config.sandboxMode && role !== "SANDBOX_PAGE") requireThat(path.includes(ids.SANDBOX_PAGE), "smoke_destination_outside_sandbox");
    if (role === "STATE_DATABASE") requireThat(path.includes(ids.MEMORY_PAGE), "state_database_outside_memory");
    if (role.endsWith("DATABASE")) {
      const matches = [...new Set([...pageText(fetched).matchAll(/collection:\/\/([0-9a-f-]{32,36})/gi)].map((m) => notionId(m[1])))];
      requireThat(matches.length === 1 && !protectedIds.includes(matches[0]), "ambiguous_data_source");
      sources[role] = matches[0];
      await client.call("notion-fetch", { id: matches[0] });
    }
  }
  requireThat(new Set(Object.values(sources)).size === 3, "shared_data_source_forbidden");
  return sources;
}
const cardNames = { scope: "범위", contracts: "핵심 계약", evidence: "근거 파일·심볼", revision: "리비전", base_sha: "기준 SHA", prs: "반영한 PR", records: "적용 기록", keywords: "키워드" };
export function createMcpStore({ client, config, sources, journal }) {
  const { repository } = config;
  const owned = new Map();
  const failures = [];
  async function mutation(work) {
    const owner = await journal.beginWrite();
    const result = await work();
    await journal.finishWrite(owner);
    return result;
  }
  async function rows(role, key) {
    const filter = { and: [{ property: "저장소", rich_text: { equals: repository } }, ...(key === undefined ? [] : [{ property: "MCP 키", rich_text: { equals: key } }])] };
    const data = await client.call("notion-query-data-sources", { mode: "rows", data_source_url: `collection://${sources[role]}`, filter, limit: 100 });
    // rows 모드에는 커서가 없다. 100개를 넘는 경우 일부 결과로 쓰지 않고 중단한다.
    requireThat(Array.isArray(data.results) && data.has_more === false && !data.truncated, "incomplete_row_query");
    for (const row of data.results) {
      requireThat(row["저장소"] === repository && typeof row["MCP 키"] === "string" && (key === undefined || row["MCP 키"] === key), "row_filter_not_enforced");
      row.id = idFromUrl(row.id ?? row.url);
      requireThat(!config.protectedIds.includes(row.id) && !Object.values(config.ids).includes(row.id), "protected_row");
      owned.set(row.id, role);
    }
    return data.results;
  }
  async function one(role, key) {
    const found = await rows(role, key);
    requireThat(found.length <= 1, "duplicate_business_key");
    return found[0] ?? null;
  }
  async function readOwned(id) {
    requireThat(owned.has(id), "unowned_page");
    const result = await client.call("notion-fetch", { id });
    requireThat(ancestors(result).includes(sources[owned.get(id)]), "row_parent_mismatch");
    return result;
  }
  async function updateProperties(id, properties) {
    return mutation(async () => {
    await readOwned(id);
    await client.call("notion-update-page", { page_id: id, command: "update_properties", properties, allow_async: false });
    const actual = pageProperties(await readOwned(id));
    requireThat(Object.entries(properties).every(([key, value]) => JSON.stringify(actual[key]) === JSON.stringify(value)), "property_readback_mismatch");
    });
  }
  async function replaceSection(id, kind, content) {
    const before = pageBody(await readOwned(id));
    const old = section(before, kind);
    if (old === content) return;
    return mutation(async () => {
    try {
      await client.call("notion-update-page", { page_id: id, command: "update_content",
        content_updates: [{ old_str: old, new_str: content }], allow_async: false });
    } catch (error) {
      if (error.code !== "write_outcome_unknown") throw error;
      const after = pageBody(await readOwned(id));
      requireThat(section(after, kind) === content, "write_outcome_unknown");
    }
    const after = pageBody(await readOwned(id));
    requireThat(section(after, kind) === content, "content_readback_mismatch");
    requireThat(before.replace(old, "") === after.replace(section(after, kind), ""), "unmanaged_content_changed");
    });
  }
  async function create(role, key, properties, content) {
    return mutation(async () => {
    let result;
    // 조회와 잠금 획득 사이 다른 실행이 만든 행도 같은 키로 재사용한다.
    const appeared = await one(role, key);
    if (appeared) result = { pages: [appeared] };
    try {
      if (!result) result = await client.call("notion-create-pages", { parent: { data_source_id: sources[role] }, allow_async: false,
        pages: [{ properties: { ...properties, "MCP 키": key, "저장소": repository }, content }] });
    } catch (error) {
      if (error.code !== "write_outcome_unknown") throw error;
      // 생성 응답 유실 뒤 조회에 나타나지 않으면 중단한다. 같은 실행에서 재생성하지 않는다.
      const recovered = await one(role, key);
      requireThat(recovered, "write_outcome_unknown");
      result = { pages: [recovered] };
    }
    requireThat(result.pages?.length === 1, "unexpected_created_pages");
    const id = idFromUrl(result.pages[0].id ?? result.pages[0].url);
    owned.set(id, role);
    const fetched = await readOwned(id);
    requireThat(pageBody(fetched).trim() === content.trim(), "create_content_readback_mismatch");
    const actual = pageProperties(fetched);
    requireThat(Object.entries({ ...properties, "MCP 키": key, "저장소": repository }).every(([key, value]) => JSON.stringify(actual[key]) === JSON.stringify(value)), "create_property_readback_mismatch");
    return { id, url: `https://www.notion.so/${id}` };
    });
  }
  const stateKey = (number) => `state:${number}`;
  async function readState(number) {
    const row = await one("STATE_DATABASE", stateKey(number));
    if (!row) return null;
    const value = decodeState(pageBody(await readOwned(row.id)));
    requireThat(value.repo === repository && value.pr === number, "state_identity_mismatch");
    return value;
  }
  async function saveState(number, value) {
    const key = stateKey(number), row = await one("STATE_DATABASE", key);
    const content = encodeState({ ...value, repo: repository, pr: number });
    if (row) {
      const before = decodeState(pageBody(await readOwned(row.id)));
      requireThat(!Number.isFinite(before.seq) || !Number.isFinite(value.seq) || value.seq >= before.seq, "stale_state_write");
      requireThat(!Number.isFinite(value.seq) || value.seq !== before.seq || digest(before) === digest({ ...value, repo: repository, pr: number }), "state_sequence_conflict");
      await replaceSection(row.id, "STATE", content);
    } else await create("STATE_DATABASE", key, { "이름": `PR #${number} 상태` }, content);
  }
  const api = {
    failures,
    readState, saveState,
    readOps: async () => (await readState(0)) ?? {},
    saveOps: (ops) => saveState(0, ops),
    async publishPr({ prNumber, report, makeDiagram }) {
      const key = `pr:${prNumber}`, row = await one("PR_DATABASE", key);
      const properties = { "이름": report.title, ...report.properties, "기록": LABELS.record.latest };
      // MCP는 날짜와 multi_select를 별도 평탄 키·JSON 문자열로 받는다.
      if (properties["마지막 분석"]) { properties["date:마지막 분석:start"] = properties["마지막 분석"]; delete properties["마지막 분석"]; }
      if (Array.isArray(properties["태그"])) properties["태그"] = JSON.stringify(properties["태그"]);
      const content = managed("REPORT", blocksMarkdown(report.blocks));
      let page, diagram = null;
      if (!row) {
        const generated = makeDiagram?.();
        const appendix = generated ? `\n\n${managed("DIAGRAM", blocksMarkdown(generated.blocks))}` : "";
        page = await create("PR_DATABASE", key, properties, `${content}${appendix}\n\n## 리더 메모\n이 구간은 자동 갱신하지 않습니다.`);
        diagram = generated ? { ...generated.meta, created: true } : null;
      } else {
        await replaceSection(row.id, "REPORT", content);
        await updateProperties(row.id, properties);
        page = row;
      }
      return { page_id: page.id, url: page.url ?? `https://www.notion.so/${page.id}`, created: !row, diagram,
        report_block_ids: [], undeleted_ids: [], deleted: 0 };
    },
    async markStatus(prNumber, status, extra = {}) {
      const row = await one("PR_DATABASE", `pr:${prNumber}`);
      if (!row) return 0;
      await updateProperties(row.id, { "상태": status, ...extra }); return 1;
    },
    async setPrProperties(prNumber, properties) {
      const row = await one("PR_DATABASE", `pr:${prNumber}`);
      if (!row) return null;
      await updateProperties(row.id, properties); return row.id;
    },
    async readCards() {
      const result = {};
      for (const row of await rows("CARD_DATABASE")) {
        requireThat(row["MCP 키"].startsWith("card:"), "unexpected_card_key");
        const tag = row["MCP 키"].slice(5);
        requireThat(!result[tag], "duplicate_card_tag");
        const properties = pageProperties(await readOwned(row.id));
        result[tag] = { ...cardFromFields(tag, Object.fromEntries(Object.entries(cardNames).map(([field, name]) => [field, properties[name]]))), id: row.id };
      }
      return result;
    },
    async writeCard(tag, card, expectedRevision) {
      const key = `card:${tag}`, row = await one("CARD_DATABASE", key);
      const before = row ? pageProperties(await readOwned(row.id)) : null;
      if (Number(before?.["리비전"] ?? 0) !== expectedRevision) return false;
      const fields = cardToFields(card);
      const properties = { "이름": tag, ...Object.fromEntries(Object.entries(cardNames).map(([field, name]) => [name, fields[field]])) };
      if (row) {
        // 사람 편집과의 완전한 CAS는 MCP가 제공하지 않는다. 직전 재조회와 리비전 검사를 함께 사용한다.
        requireThat(digest(pageProperties(await readOwned(row.id))) === digest(before), "card_changed_during_write");
        await updateProperties(row.id, properties);
      } else await create("CARD_DATABASE", key, properties, "영역 요약 카드 — 속성에서 관리합니다.");
      return true;
    },
  };
  // 기존 파이프라인이 잡아 경고로 바꾼 저장 오류도 신설 워크플로에서는 실패로 집계한다.
  return Object.fromEntries(Object.entries(api).map(([name, value]) => [name, typeof value !== "function" ? value : async (...args) => {
    requireThat(failures.length === 0, "prior_store_operation_failed");
    try { return await value(...args); }
    catch (error) { const code = error instanceof McpError ? error.code : "mcp_store_failed"; failures.push({ operation: name, code }); throw new McpError(code); }
  }]));
}
