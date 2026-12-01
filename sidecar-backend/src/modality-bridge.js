'use strict';

/**
 * 原始数据层桥接：ClickHouse 时序点 + 平台数据目录里的原始文件。
 *
 * 为什么用 HTTP 接口而不是 npm 驱动：实测 Node 内置 fetch 直接打 JSONEachRow
 * 就能批量写（1 万行 62ms），少一个依赖就少一处离线安装失败的可能。
 * 事实依据见 docs/timeseries-store-baseline.md。
 */

const fs = require('node:fs');
const path = require('node:path');
const { dataDir } = require('./paths');

/** 标识符白名单：ClickHouse 的库表名不能参数化，只能先校验再拼 */
function identifier(value, fallback) {
  const text = String(value ?? '').trim();
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(text) ? text : fallback;
}

function endpoint(source) {
  const host = String(source?.host ?? '127.0.0.1').trim();
  const port = Number(source?.port ?? 8123);
  return `http://${host}:${port}`;
}

async function request(source, query, body = null) {
  const user = String(source?.user ?? 'default');
  const password = String(source?.password ?? '');
  const headers = { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` };
  if (body !== null) headers['Content-Type'] = 'application/json';
  const url = `${endpoint(source)}/?query=${encodeURIComponent(query)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: body === null ? undefined : body,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${text.slice(0, 400)}`);
  return text.trim();
}

/** 建表：排序键对应「某实体某信号在某时间窗」的典型查询 */
async function ensureTable(source) {
  const db = identifier(source?.database, 'mcpb');
  const table = identifier(source?.ts_table, 'signals');
  await request(source, `CREATE DATABASE IF NOT EXISTS \`${db}\``);
  await request(
    source,
    `CREATE TABLE IF NOT EXISTS \`${db}\`.\`${table}\` (
      entity_id LowCardinality(String),
      entity_type LowCardinality(String),
      signal LowCardinality(String),
      ts DateTime64(3),
      value Float64,
      tags Map(String, String)
    ) ENGINE = MergeTree
      PARTITION BY toYYYYMM(ts)
      ORDER BY (entity_id, signal, ts)`
  );
  return { database: db, table };
}

/**
 * `/ping` 不校验认证，探针必须跑一次真实查询（基线文档 §2）。
 */
async function probeSource(source) {
  const version = await request(source, 'SELECT version()');
  return { ok: true, version };
}

/** 把外部时间戳规整成 ClickHouse DateTime64(3) 接受的形状 */
function normalizeTs(value) {
  if (value instanceof Date) return value.toISOString().replace('T', ' ').replace('Z', '');
  const text = String(value ?? '').trim();
  if (!text) return new Date().toISOString().replace('T', ' ').replace('Z', '');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(text)) return text;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error(`无法识别的时间戳: ${text}`);
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

/** 批量写时序点；一次 POST 多行 JSONEachRow */
async function ingestTimeseries(source, points) {
  if (!Array.isArray(points) || points.length === 0) throw new Error('points 必须是非空数组');
  const { database, table } = await ensureTable(source);
  const rows = points.map((point) =>
    JSON.stringify({
      entity_id: String(point.entityId ?? point.entity_id ?? ''),
      entity_type: String(point.entityType ?? point.entity_type ?? ''),
      signal: String(point.signal ?? ''),
      ts: normalizeTs(point.ts),
      value: Number(point.value ?? 0),
      tags: point.tags && typeof point.tags === 'object' ? point.tags : {},
    })
  );
  await request(
    source,
    `INSERT INTO \`${database}\`.\`${table}\` FORMAT JSONEachRow`,
    rows.join('\n')
  );
  return { written: rows.length, database, table };
}

/** 时间范围查询；返回 JSONEachRow 解析后的行 */
async function queryTimeseries(source, params = {}) {
  const { database, table } = ensureNames(source);
  const conditions = [];
  if (params.entityId) conditions.push(`entity_id = ${quote(params.entityId)}`);
  if (params.entityType) conditions.push(`entity_type = ${quote(params.entityType)}`);
  if (params.signal) conditions.push(`signal = ${quote(params.signal)}`);
  if (params.from) conditions.push(`ts >= ${quote(normalizeTs(params.from))}`);
  if (params.to) conditions.push(`ts <= ${quote(normalizeTs(params.to))}`);
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
  const limit = Math.min(Math.max(Number(params.limit ?? 200) || 200, 1), 5000);
  const query =
    `SELECT entity_id, entity_type, signal, ts, value, tags ` +
    `FROM \`${database}\`.\`${table}\`${where} ORDER BY ts DESC LIMIT ${limit} FORMAT JSONEachRow`;
  const text = await request(source, query);
  if (!text) return [];
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function ensureNames(source) {
  return {
    database: identifier(source?.database, 'mcpb'),
    table: identifier(source?.ts_table, 'signals'),
  };
}

function quote(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/**
 * 规则驱动的非结构化语义提取：只读文件名、MIME 与可读文本前缀。
 * 不调用模型、不做向量化 —— 与 docs/ontology-next.md §7 的决策一致。
 */
function extractFileMeta({ name, mime = '', buffer = Buffer.alloc(0) }) {
  const base = path.basename(String(name ?? 'file'));
  const stem = base.replace(/\.[^.]+$/, '');
  const parts = stem.split(/[_\-\s]+/).filter(Boolean);
  const textTypes = /^(text\/|application\/json|application\/xml|application\/csv)/i.test(mime) ||
    /\.(txt|md|csv|json|log|xml|yaml|yml)$/i.test(base);
  const excerpt = textTypes ? buffer.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 2000) : '';
  const kind = /^image\//i.test(mime)
    ? 'image'
    : /^audio\//i.test(mime)
      ? 'audio'
      : /^video\//i.test(mime)
        ? 'video'
        : /\.(log|json|csv)$/i.test(base)
          ? 'log'
          : 'document';
  return {
    name: base,
    mime: mime || 'application/octet-stream',
    kind,
    excerpt,
    metadata: parts.map((value, index) => ({ key: `token_${index + 1}`, value })),
  };
}

/** 原始文件落到数据目录 assets/<id>/<安全文件名> */
function saveAssetFile(id, name, buffer) {
  const safeName = path.basename(String(name ?? 'asset.bin')).replace(/[^A-Za-z0-9._-]/g, '_');
  const dir = path.join(dataDir(), 'assets', String(id ?? 0).replace(/[^A-Za-z0-9_-]/g, '') || '0');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeName);
  fs.writeFileSync(file, buffer);
  return file;
}

function removeAssetFile(filePath) {
  const root = path.resolve(path.join(dataDir(), 'assets'));
  const resolved = path.resolve(String(filePath ?? ''));
  if (!resolved.startsWith(`${root}${path.sep}`)) return false;
  fs.rmSync(path.dirname(resolved), { recursive: true, force: true });
  return true;
}

module.exports = {
  ensureTable,
  probeSource,
  ingestTimeseries,
  queryTimeseries,
  extractFileMeta,
  saveAssetFile,
  removeAssetFile,
};
