// 오프라인 검증용 MCP 서버. 실제 서버에서 수집한 응답으로 오인하지 않도록 합성 계약임을 명시한다.
import { McpError, REQUIRED_TOOLS, notionId } from './core.mjs';
export const id = (n) => Number(n).toString(16).padStart(32, '0');
export const syntheticCatalog = REQUIRED_TOOLS.map((name) => ({ name, inputSchema: { type: 'object', properties: {} } }));
export function fixture() {
  const config = { repository: 'o/r', workspaceId: id(90), protectedIds: [id(91), id(92), id(93)], sandboxMode: true,
    ids: { ROOT_PAGE: id(1), PR_DATABASE: id(2), CARD_DATABASE: id(3), MEMORY_PAGE: id(4), STATE_DATABASE: id(5), SANDBOX_PAGE: id(6) } };
  const sources = { PR_DATABASE: id(12), CARD_DATABASE: id(13), STATE_DATABASE: id(15) };
  const pages = new Map(), calls = [];
  let seq = 100, fault = () => null, pending = false, overrideRows = null;
  const journal = {
    async beginWrite() { if (pending) throw new McpError('unresolved_previous_write'); pending = true; return 'owner'; },
    async finishWrite() { pending = false; },
    get pending() { return pending; },
  };
  function fetched(page) {
    return { properties: structuredClone(page.properties), path: [page.parent, config.ids.ROOT_PAGE],
      text: `<page>\n<properties>\n${JSON.stringify(page.properties)}\n</properties>\n<content>\n${page.content}\n</content>\n</page>` };
  }
  const client = { metrics: { requests: 0 }, async call(name, args) {
    client.metrics.requests++; calls.push({ name, args: structuredClone(args) });
    const injected = fault(name, args, 'before'); if (injected) throw injected;
    let result;
    if (name === 'notion-get-self') return { workspace: { id: config.workspaceId } };
    if (name === 'notion-fetch') {
      const key = notionId(args.id), page = pages.get(key);
      if (page) result = fetched(page);
      else if (key === config.ids.ROOT_PAGE) result = { text: `IdeaLens MCP isolated workspace: ${config.repository}`, path: [] };
      else {
        const role = Object.keys(config.ids).find((r) => config.ids[r] === key);
        result = { text: sources[role] ? `collection://${sources[role]}` : 'empty', path: [config.ids.ROOT_PAGE, config.ids.SANDBOX_PAGE, config.ids.MEMORY_PAGE] };
      }
    } else if (name === 'notion-query-data-sources') {
      const source = args.data_source_url.slice('collection://'.length);
      const rows = [...pages.values()].filter((p) => p.parent === source).filter((p) => args.filter.and.every((f) => p.properties[f.property] === f.rich_text.equals));
      result = overrideRows ?? { results: rows.map((p) => ({ ...structuredClone(p.properties), url: `https://www.notion.so/${p.id}` })), has_more: false };
    } else if (name === 'notion-create-pages') {
      const p = { id: id(seq++), parent: args.parent.data_source_id, content: args.pages[0].content, properties: structuredClone(args.pages[0].properties) };
      pages.set(p.id, p); result = { pages: [{ id: p.id }] };
    } else if (name === 'notion-update-page') {
      const page = pages.get(args.page_id);
      if (args.command === 'update_properties') Object.assign(page.properties, structuredClone(args.properties));
      else {
        const { old_str, new_str } = args.content_updates[0];
        if (!page.content.includes(old_str)) throw new McpError('mcp_tool_error');
        page.content = page.content.replace(old_str, new_str);
      }
      result = { page_id: page.id };
    } else throw new Error(`Unsupported synthetic tool: ${name}`);
    const after = fault(name, args, 'after'); if (after) throw after;
    return result;
  } };
  return { client, config, sources, journal, pages, calls, setFault: (fn) => { fault = fn; }, setRows: (value) => { overrideRows = value; } };
}
