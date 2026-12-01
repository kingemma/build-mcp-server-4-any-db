'use strict';

/**
 * 多模态数据真机验证：程序内起后端 → 写真实 ClickHouse → 落盘文件 → 读回。
 *
 * 前置：基线文档 docs/timeseries-store-baseline.md 里的容器正在运行。
 * 用法：node scripts/verify-modality.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLICKHOUSE_URL = process.env.MCPB_CH_URL || 'http://127.0.0.1:18123';

const checks = [];
function record(name, pass, detail) {
  checks.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

async function main() {
  // 先探真实服务：/ping 不校验认证，必须用 SELECT version()（基线文档 §2）
  let version;
  try {
    const response = await fetch(`${CLICKHOUSE_URL}/?query=SELECT%20version()`, { method: 'POST' });
    version = (await response.text()).trim();
    if (!response.ok || !/^\d+\.\d+/.test(version)) throw new Error(version.slice(0, 120));
    record('ClickHouse 可达', true, version);
  } catch (error) {
    record('ClickHouse 可达', false, error.message);
    console.error(`\n请先按 docs/timeseries-store-baseline.md 启动容器：\n${CLICKHOUSE_URL}`);
    process.exitCode = 1;
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpb-modality-'));
  process.env.MCP_BUILDER_DATA_DIR = path.join(workDir, 'data');
  process.env.MCP_BUILDER_DB = path.join(workDir, 'mcp-builder.db');

  const { createBackend } = require(path.join(ROOT, 'sidecar-backend', 'src', 'index.js'));
  const backend = await createBackend({ dbPath: process.env.MCP_BUILDER_DB });
  const rpc = async (method, params = {}) => {
    const response = await backend.router.dispatch({ jsonrpc: '2.0', id: 1, method, params });
    if (response.error) throw new Error(`${method}: ${response.error.message}`);
    return response.result;
  };

  try {
    const added = await rpc('modality.sources.add', {
      name: 'Verify CH',
      host: '127.0.0.1',
      port: Number(new URL(CLICKHOUSE_URL).port) || 8123,
      database: 'mcpb_verify',
      user: 'default',
      password: '',
      tsTable: 'signals',
    });
    record('登记时序库', added.source.id > 0, `id=${added.source.id}`);

    const probe = await rpc('modality.timeseries.probe', { sourceId: added.source.id });
    record('探针读到真实版本', probe.ok === true, probe.version ?? probe.reason);

    const now = Date.now();
    // 唯一实体 id：ClickHouse 是复用的真实服务，多次运行不能互相污染断言
    const armId = `arm-verify-${now.toString(36)}`;
    const sensorId = `sensor-verify-${now.toString(36)}`;
    const points = [
      { entityId: armId, entityType: 'robot_arm', signal: 'joint_1_angle', unit: 'deg', ts: new Date(now).toISOString(), value: 12.5, tags: { robot: 'UR5' } },
      { entityId: armId, entityType: 'robot_arm', signal: 'joint_1_angle', unit: 'deg', ts: new Date(now + 1000).toISOString(), value: 13.1, tags: { robot: 'UR5' } },
      { entityId: sensorId, entityType: 'sensor', signal: 'temperature', unit: 'C', ts: new Date(now).toISOString(), value: 26.4, tags: { floor: '2' } },
    ];
    const ingested = await rpc('modality.timeseries.ingest', { sourceId: added.source.id, points });
    record('真实写入 3 个点', ingested.result.written === 3, JSON.stringify(ingested.result));

    // 直连 ClickHouse 对照，确认不是平台自己记的假账
    const direct = execFileSync(
      'curl.exe',
      ['-sS', '-X', 'POST', `${CLICKHOUSE_URL}/`, '--data-binary', 'SELECT count() FROM mcpb_verify.signals FORMAT TSV'],
      { encoding: 'utf8' }
    ).trim();
    record('ClickHouse 实表有数据', Number(direct) >= 3, `count=${direct}`);

    const queried = await rpc('modality.timeseries.query', {
      sourceId: added.source.id,
      entityId: armId,
      signal: 'joint_1_angle',
      limit: 10,
    });
    record('按实体/信号读回', queried.rows.length === 2, `rows=${queried.rows.length}`);

    const digest = await rpc('modality.digest');
    record(
      '形态摘要含两条流',
      digest.digest.streams.length === 2 && digest.digest.streams.some((s) => s.signal === 'temperature'),
      JSON.stringify(digest.digest.streams.map((s) => s.signal))
    );

    const asset = await rpc('modality.assets.add', {
      name: 'UR5_joint_calibration_log.txt',
      mime: 'text/plain',
      contentBase64: Buffer.from('joint 1 offset 0.35 deg\njoint 2 offset -0.12 deg').toString('base64'),
    });
    record('非结构化原文落盘', fs.existsSync(asset.asset.path), asset.asset.path);
    record('规则提取文本片段', asset.asset.excerpt.includes('joint 1 offset'), asset.asset.excerpt.slice(0, 60));
    record('规则提取文件名标签', asset.asset.metadata.some((item) => item.value === 'UR5'), JSON.stringify(asset.asset.metadata));

    const assets = await rpc('modality.assets.list');
    await rpc('modality.assets.remove', { id: asset.asset.id });
    const afterRemove = await rpc('modality.assets.list');
    record('删除资产同时删文件', !fs.existsSync(asset.asset.path) && afterRemove.assets.length < assets.assets.length, asset.asset.path);
  } finally {
    await backend.stop();
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch (error) {
      // SQLite 连接未显式关闭时 Windows 会短暂持有句柄；清理失败不影响验证结论
      console.log(`临时目录未清理：${workDir}（${error.message}）`);
    }
  }

  const failed = checks.filter((item) => !item.pass).length;
  console.log(`\n合计 ${checks.length} 项，通过 ${checks.length - failed}，失败 ${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('FAIL 验证异常：', error);
  process.exitCode = 1;
});
