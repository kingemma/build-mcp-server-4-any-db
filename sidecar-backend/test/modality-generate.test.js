'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { generateOntology } = require('../src/ontology-generate');
const { lintOntology } = require('../src/ontology-lint');

test('没有关系表时仍能仅凭形态摘要生成 signal / asset 条目', async () => {
  const chatFn = async (_config, messages) => {
    const user = messages[1]?.content ?? '';
    const kind = /请只生成「(\w+)」这一类条目/.exec(user)?.[1];
    if (kind === 'signal') {
      assert.match(user, /id=1/);
      assert.match(user, /joint_1_angle/);
      return JSON.stringify({
        signal: [
          {
            name: '一号关节角',
            definition: '机械臂一号关节的当前角度',
            aliases: ['joint 1'],
            tables: [],
            payload: { stream: '1', unit: 'deg', samplingHz: 50 },
          },
        ],
      });
    }
    if (kind === 'asset') {
      assert.match(user, /id=2/);
      return JSON.stringify({
        asset: [
          {
            name: '校准手册',
            definition: '机械臂标定流程说明',
            aliases: [],
            tables: [],
            payload: { asset: '2', mime: 'application/pdf' },
          },
        ],
      });
    }
    return '{}';
  };

  const result = await generateOntology({
    schema: { tables: [], relationships: [] },
    modelConfig: { id: 'fake' },
    chatFn,
    modality: {
      streams: [{ id: 1, entityType: 'robot_arm', entityId: 'arm-01', signal: 'joint_1_angle', unit: 'deg', samplingHz: 50, tags: {} }],
      assets: [{ id: 2, name: 'calibration.pdf', kind: 'document', mime: 'application/pdf', excerpt: 'joint calibration', metadata: [] }],
    },
  });

  assert.strictEqual(result.generated, true);
  assert.strictEqual(result.counts.signal, 1);
  assert.strictEqual(result.counts.asset, 1);
  assert.strictEqual(result.entries.find((item) => item.kind === 'signal').payload.stream, '1');
  assert.strictEqual(result.entries.find((item) => item.kind === 'asset').payload.asset, '2');
});

test('体检能指出缺少引用的多模态条目', () => {
  const report = lintOntology([
    { id: 1, kind: 'signal', name: '无源信号', database: '', payload: {} },
    { id: 2, kind: 'asset', name: '无源资产', database: '', payload: {} },
  ]);
  const ids = report.issues.map((item) => item.rule);
  assert.ok(ids.includes('signal-no-stream'));
  assert.ok(ids.includes('asset-no-ref'));
});
