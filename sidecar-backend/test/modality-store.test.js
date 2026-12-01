'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ModalityStore } = require('../src/modality-store');

function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modality-store-'));
  const store = new ModalityStore(path.join(dir, 'mcp-builder.db'));
  return Promise.resolve(fn(store, dir)).finally(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('sources：新增、读取与删除', async () => {
  await withStore(async (store) => {
    const source = store.addSource({
      name: 'Lab CH',
      host: '127.0.0.1',
      port: 8123,
      database: 'mcpb',
      user: 'default',
      password: 'secret',
    });
    assert.strictEqual(source.name, 'Lab CH');
    assert.strictEqual(source.port, 8123);
    assert.strictEqual(store.listSources().length, 1);
    // 密码不进列表（只给连接测试用），避免前端误展示
    assert.strictEqual(store.listSources()[0].password, undefined);

    store.removeSource(source.id);
    assert.strictEqual(store.listSources().length, 0);
  });
});

test('sources：拒绝非法端口', async () => {
  await withStore(async (store) => {
    assert.throws(
      () => store.addSource({ name: 'x', host: 'h', port: 70000, database: 'd' }),
      /port/
    );
  });
});

test('streams：同一实体同一信号重复导入只更新一条', async () => {
  await withStore(async (store) => {
    store.addStream({ entityId: 'arm-01', signal: 'joint_1_angle', unit: 'deg', samplingHz: 50 });
    store.addStream({ entityId: 'arm-01', signal: 'joint_1_angle', unit: 'rad', samplingHz: 100 });
    const streams = store.listStreams();
    assert.strictEqual(streams.length, 1);
    assert.strictEqual(streams[0].unit, 'rad');
    assert.strictEqual(streams[0].sampling_hz, 100);
  });
});

test('digest：同时包含流与资产摘要，且资产只带片段', async () => {
  await withStore(async (store) => {
    store.addStream({ entityId: 'sensor-07', signal: 'temperature', unit: 'C', tags: { floor: '2' } });
    store.addAsset({
      name: 'manual.pdf',
      kind: 'document',
      mime: 'application/pdf',
      size: 100,
      path: '/data/assets/manual.pdf',
      excerpt: 'x'.repeat(1000),
    });
    const digest = store.digest();
    assert.strictEqual(digest.streams.length, 1);
    assert.deepStrictEqual(digest.streams[0].tags, { floor: '2' });
    assert.strictEqual(digest.assets.length, 1);
    assert.strictEqual(digest.assets[0].excerpt.length, 400);
  });
});
