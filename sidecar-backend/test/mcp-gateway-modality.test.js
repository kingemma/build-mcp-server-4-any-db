'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { createMcpGateway, TIMESERIES_TOOL, ASSET_TOOL } = require('../src/mcp-gateway');

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const close = (server) => new Promise((resolve) => server.close(resolve));

/** 假上游：tools/list 返回空工具集，其余请求不该被用到（平台自答） */
async function withGateway(fn) {
  const upstream = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } })}\n\n`
    );
  });
  const upstreamPort = await listen(upstream);

  const modality = {
    async queryTimeseries(args) {
      return { rows: [{ entity_id: args.entityId, signal: args.signal, ts: '2026-12-01 10:00:00.000', value: 12.5, tags: {} }] };
    },
    searchAssets({ query }) {
      return { items: [{ id: 7, name: `manual-${query}.pdf`, kind: 'document', mime: 'application/pdf', excerpt: '', path: '/data/7/manual.pdf', reason: `命中 ${query}` }] };
    },
  };
  const gateway = createMcpGateway({
    resolveTarget: () => `http://127.0.0.1:${upstreamPort}`,
    secret: 'test-secret',
    verify: () => ({ role: 'admin' }),
    modality,
  });
  const server = http.createServer(gateway.handle);
  const port = await listen(server);

  try {
    await fn(port);
  } finally {
    await close(server);
    await close(upstream);
  }
}

async function call(port, message) {
  const response = await fetch(`http://127.0.0.1:${port}/api/v1/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  const data = /^data: (.*)$/m.exec(text);
  if (!data) throw new Error(`没有 SSE 数据帧：${text.slice(0, 200)}`);
  return JSON.parse(data[1]);
}

test('tools/list 在只有多模态能力时也注入两个工具', async () => {
  await withGateway(async (port) => {
    const message = await call(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = message.result.tools.map((item) => item.name);
    assert.ok(names.includes(TIMESERIES_TOOL.name));
    assert.ok(names.includes(ASSET_TOOL.name));
    // 没有本体时不能注入无法回答的本体工具
    assert.ok(!names.includes('business_ontology'));
  });
});

test('query_timeseries 由平台自答，不转发给 GraphJin', async () => {
  await withGateway(async (port) => {
    const message = await call(port, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: TIMESERIES_TOOL.name, arguments: { entityId: 'arm-01', signal: 'angle' } },
    });
    assert.strictEqual(message.result.isError, false);
    assert.strictEqual(message.result.structuredContent.kind, 'time-series');
    assert.strictEqual(message.result.structuredContent.rows[0].entity_id, 'arm-01');
    assert.match(message.result.content[0].text, /arm-01\/angle = 12.5/);
  });
});

test('search_data_assets 返回命中理由与原文路径', async () => {
  await withGateway(async (port) => {
    const message = await call(port, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: ASSET_TOOL.name, arguments: { query: 'UR5' } },
    });
    assert.strictEqual(message.result.structuredContent.kind, 'data-assets');
    assert.match(message.result.content[0].text, /命中 UR5/);
    assert.match(message.result.content[0].text, /\/data\/7\/manual.pdf/);
  });
});
