'use strict';

/**
 * 多模态数据的形态元数据层。
 *
 * 为什么单独存而不用 GraphJin 的 dev.yml sources：时序点与文件不是关系表，
 * 塞进 sources 会让 query_catalog 把它们当业务表，污染现有的关系本体生成。
 * 这里只存「流与资产长什么样、原始数据在哪」，本体条目通过 id 反过来引用它。
 *
 * 原始数据不在这里：时序点写 ClickHouse，文件落数据目录。
 */

const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS modality_source (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'clickhouse',
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  database TEXT NOT NULL,
  user TEXT NOT NULL DEFAULT 'default',
  password TEXT NOT NULL DEFAULT '',
  ts_table TEXT NOT NULL DEFAULT 'signals',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS data_stream (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL DEFAULT 0,
  entity_type TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL,
  signal TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  sampling_hz REAL NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_data_stream_lookup ON data_stream(entity_id, signal);
CREATE TABLE IF NOT EXISTS data_asset (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  path TEXT NOT NULL,
  excerpt TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
`;

const now = () => new Date().toISOString();
const json = (text, fallback) => {
  try {
    const parsed = JSON.parse(text);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
};

class ModalityStore {
  /** @param {string} dbPath SQLite 文件路径，可与 ontology 共用 */
  constructor(dbPath) {
    if (!dbPath) throw new Error('dbPath 不能为空');
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  // ---- 时序库连接 ----

  listSources() {
    return this.db
      .prepare('SELECT id, name, kind, host, port, database, user, ts_table, created_at FROM modality_source ORDER BY id')
      .all();
  }

  getSource(id) {
    return this.db.prepare('SELECT * FROM modality_source WHERE id = ?').get(Number(id)) ?? null;
  }

  addSource(params) {
    const name = String(params?.name ?? '').trim();
    const host = String(params?.host ?? '').trim();
    const port = Number(params?.port ?? 8123);
    const database = String(params?.database ?? '').trim();
    if (!name || !host || !database || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('时序库需要 name / host / port / database');
    }
    const result = this.db
      .prepare(
        `INSERT INTO modality_source (name, kind, host, port, database, user, password, ts_table, created_at)
         VALUES (?, 'clickhouse', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        name,
        host,
        port,
        database,
        String(params.user ?? 'default'),
        String(params.password ?? ''),
        String(params.tsTable ?? 'signals').trim() || 'signals',
        now()
      );
    return this.getSource(Number(result.lastInsertRowid));
  }

  removeSource(id) {
    this.db.prepare('DELETE FROM data_stream WHERE source_id = ?').run(Number(id));
    this.db.prepare('DELETE FROM modality_source WHERE id = ?').run(Number(id));
    return { removed: true };
  }

  // ---- 时序流 ----

  listStreams() {
    return this.db
      .prepare('SELECT * FROM data_stream ORDER BY entity_id, signal, id')
      .all()
      .map((row) => ({ ...row, tags: json(row.tags, []) }));
  }

  addStream(params) {
    const entityId = String(params?.entityId ?? '').trim();
    const signal = String(params?.signal ?? '').trim();
    if (!entityId || !signal) throw new Error('时序流需要 entityId / signal');
    const sourceId = Number(params.sourceId ?? 0) || 0;
    if (sourceId && !this.getSource(sourceId)) throw new Error(`时序库 ${sourceId} 不存在`);
    const unit = String(params.unit ?? '');
    // 同名流更新描述与单位，避免重复导入把 digest 撑爆
    const existing = this.db
      .prepare('SELECT id FROM data_stream WHERE source_id = ? AND entity_id = ? AND signal = ?')
      .get(sourceId, entityId, signal);
    if (existing) {
      this.db
        .prepare(
          `UPDATE data_stream SET entity_type = ?, unit = ?, sampling_hz = ?, tags = ?, description = ?
           WHERE id = ?`
        )
        .run(
          String(params.entityType ?? ''),
          unit,
          Number(params.samplingHz ?? 0) || 0,
          JSON.stringify(params.tags ?? []),
          String(params.description ?? ''),
          existing.id
        );
      return this.listStreams().find((item) => item.id === existing.id);
    }
    const result = this.db
      .prepare(
        `INSERT INTO data_stream
          (source_id, entity_type, entity_id, signal, unit, sampling_hz, tags, description, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sourceId,
        String(params.entityType ?? ''),
        entityId,
        signal,
        unit,
        Number(params.samplingHz ?? 0) || 0,
        JSON.stringify(params.tags ?? []),
        String(params.description ?? ''),
        now()
      );
    return this.listStreams().find((item) => item.id === Number(result.lastInsertRowid));
  }

  removeStream(id) {
    this.db.prepare('DELETE FROM data_stream WHERE id = ?').run(Number(id));
    return { removed: true };
  }

  // ---- 非结构化资产 ----

  listAssets() {
    return this.db
      .prepare('SELECT * FROM data_asset ORDER BY id DESC')
      .all()
      .map((row) => ({ ...row, metadata: json(row.metadata, []) }));
  }

  addAsset(params) {
    const name = String(params?.name ?? '').trim();
    const path = String(params?.path ?? '').trim();
    if (!name || !path) throw new Error('资产需要 name / path');
    const result = this.db
      .prepare(
        `INSERT INTO data_asset (name, kind, mime, size, path, excerpt, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        name,
        String(params.kind ?? 'document'),
        String(params.mime ?? 'application/octet-stream'),
        Number(params.size ?? 0) || 0,
        path,
        String(params.excerpt ?? ''),
        JSON.stringify(params.metadata ?? []),
        now()
      );
    return this.listAssets().find((item) => item.id === Number(result.lastInsertRowid));
  }

  getAsset(id) {
    return this.db.prepare('SELECT * FROM data_asset WHERE id = ?').get(Number(id)) ?? null;
  }

  removeAsset(id) {
    this.db.prepare('DELETE FROM data_asset WHERE id = ?').run(Number(id));
    return { removed: true };
  }

  /**
   * 给本体生成用的数据形态摘要。
   *
   * 只给结构化描述，不把原始点或文件文本塞进 prompt —— 后者会立刻撑爆上下文。
   */
  digest() {
    return {
      streams: this.listStreams().map((s) => ({
        id: s.id,
        entityType: s.entity_type,
        entityId: s.entity_id,
        signal: s.signal,
        unit: s.unit,
        samplingHz: s.sampling_hz,
        tags: s.tags,
        description: s.description,
      })),
      assets: this.listAssets().map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        mime: a.mime,
        size: a.size,
        excerpt: a.excerpt.slice(0, 400),
        metadata: a.metadata,
      })),
    };
  }
}

module.exports = { ModalityStore };
