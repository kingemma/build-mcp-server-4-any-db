'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ensureTable,
  probeSource,
  ingestTimeseries,
  queryTimeseries,
  extractFileMeta,
  saveAssetFile,
  removeAssetFile,
} = require('../src/modality-bridge');

const SOURCE = {
  host: '127.0.0.1',
  port: 18123,
  database: 'mcpb',
  user: 'default',
  password: '',
  ts_table: 'signals',
};

/** 用假 fetch 捕获 HTTP 请求，验证 SQL 与写入形状，不依赖外部服务 */
function withFetch(fn, body = '25.3.14.14') {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return { ok: true, status: 200, text: async () => body };
  };
  return Promise.resolve(fn(calls)).finally(() => {
    global.fetch = original;
  });
}

test('probeSource：走真实查询而不是 /ping', async () => {
  await withFetch(async (calls) => {
    const result = await probeSource(SOURCE);
    assert.strictEqual(result.version, '25.3.14.14');
    assert.match(decodeURIComponent(calls[0].url), /SELECT version\(\)/);
  });
});

test('ensureTable：建表按实体/信号/时间排序', async () => {
  await withFetch(async (calls) => {
    await ensureTable(SOURCE);
    const sql = calls.map((call) => decodeURIComponent(call.url)).join('\n');
    assert.match(sql, /CREATE DATABASE IF NOT EXISTS `mcpb`/);
    assert.match(sql, /ORDER BY \(entity_id, signal, ts\)/);
    assert.match(sql, /DateTime64\(3\)/);
  });
});

test('ingestTimeseries：JSONEachRow 一次 POST 多行', async () => {
  await withFetch(async (calls) => {
    const result = await ingestTimeseries(SOURCE, [
      { entityId: 'arm-01', signal: 'angle', ts: '2026-12-01T10:00:00Z', value: 1 },
      { entityId: 'arm-01', signal: 'angle', value: 2, tags: { unit: 'deg' } },
    ]);
    assert.strictEqual(result.written, 2);
    const insert = calls.find((call) => decodeURIComponent(call.url).includes('INSERT INTO'));
    assert.ok(insert);
    const rows = insert.options.body.split('\n').map((line) => JSON.parse(line));
    assert.strictEqual(rows[0].ts, '2026-12-01 10:00:00.000');
    assert.deepStrictEqual(rows[1].tags, { unit: 'deg' });
  });
});

test('queryTimeseries：按实体/信号/时间窗拼 WHERE 并限制上限', async () => {
  await withFetch(async (calls) => {
    await queryTimeseries(SOURCE, {
      entityId: "arm-01' OR 1=1 --",
      signal: 'angle',
      from: '2026-12-01',
      limit: 99999,
    });
    const sql = decodeURIComponent(calls[0].url);
    assert.match(sql, /LIMIT 5000/);
    assert.match(sql, /signal = 'angle'/);
    // 引号必须转义，否则参数能改写 WHERE
    assert.doesNotMatch(sql, /'arm-01' OR/);
    assert.match(sql, /ts >= '/);
  }, '');
});

test('extractFileMeta：从文件名/MIME 规则提取，不依赖模型', () => {
  const meta = extractFileMeta({
    name: 'UR5_joint_calibration_log.csv',
    mime: 'text/csv',
    buffer: Buffer.from('time,angle\n10:00,12.5'),
  });
  assert.strictEqual(meta.kind, 'log');
  assert.match(meta.excerpt, /time,angle/);
  assert.ok(meta.metadata.some((item) => item.value === 'UR5'));
});

test('extractFileMeta：二进制文件不读片段', () => {
  const meta = extractFileMeta({ name: 'photo.png', mime: 'image/png', buffer: Buffer.from([0, 1, 2]) });
  assert.strictEqual(meta.kind, 'image');
  assert.strictEqual(meta.excerpt, '');
});

test('saveAssetFile / removeAssetFile：越界路径不会被删除', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modality-file-'));
  const previous = process.env.MCP_BUILDER_DATA_DIR;
  process.env.MCP_BUILDER_DATA_DIR = dir;
  try {
    const file = saveAssetFile('abc-123', '../escape.txt', Buffer.from('hello'));
    assert.match(file, /assets[/\\]abc-123[/\\]escape\.txt$/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'hello');
    assert.strictEqual(removeAssetFile(path.join(dir, 'outside.txt')), false);
    assert.strictEqual(removeAssetFile(file), true);
  } finally {
    if (previous === undefined) delete process.env.MCP_BUILDER_DATA_DIR;
    else process.env.MCP_BUILDER_DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
