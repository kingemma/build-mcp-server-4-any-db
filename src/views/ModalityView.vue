<script setup>
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { useI18n } from 'vue-i18n';
import { rpc } from '../api/rpc';

/**
 * 多模态数据页：时序点写外部 ClickHouse，原始文件落平台数据目录。
 *
 * 本体只描述语义（signal / asset 两类条目），不复制数据；这一页负责把「形态元数据」
 * 登记进平台，本体构建页生成时会自动把它作为额外的输入摘要。
 */
const { t } = useI18n();

const sources = ref([]);
const streams = ref([]);
const assets = ref([]);
const probeResult = ref(null);
const queryRows = ref([]);
const busy = ref(false);

const sourceForm = reactive({
  name: 'ClickHouse',
  host: '127.0.0.1',
  port: 8123,
  database: 'mcpb',
  user: 'default',
  password: '',
  tsTable: 'signals',
});
const pointsText = ref('[\n  { "entityId": "arm-01", "signal": "joint_1_angle", "value": 12.5, "unit": "deg", "tags": { "robot": "UR5" } }\n]');
const queryForm = reactive({ entityId: '', signal: '', from: '', to: '', limit: 200 });

async function load() {
  const [s, st, a] = await Promise.all([
    rpc('modality.sources.list'),
    rpc('modality.streams.list'),
    rpc('modality.assets.list'),
  ]);
  sources.value = s.sources ?? [];
  streams.value = st.streams ?? [];
  assets.value = a.assets ?? [];
}

async function addSource() {
  busy.value = true;
  try {
    await rpc('modality.sources.add', sourceForm);
    ElMessage.success(t('modality.sourceAdded'));
    await load();
  } finally {
    busy.value = false;
  }
}

async function probe() {
  const source = sources.value[0];
  if (!source) return;
  busy.value = true;
  try {
    probeResult.value = await rpc('modality.timeseries.probe', { sourceId: source.id });
  } finally {
    busy.value = false;
  }
}

async function ingest() {
  const source = sources.value[0];
  if (!source) return;
  let points;
  try {
    points = JSON.parse(pointsText.value);
  } catch (error) {
    ElMessage.error(t('modality.invalidJson', { message: error.message }));
    return;
  }
  busy.value = true;
  try {
    const result = await rpc('modality.timeseries.ingest', { sourceId: source.id, points });
    ElMessage.success(t('modality.ingested', { count: result.result.written }));
    await load();
  } finally {
    busy.value = false;
  }
}

async function query() {
  const source = sources.value[0];
  if (!source) return;
  busy.value = true;
  try {
    const result = await rpc('modality.timeseries.query', { sourceId: source.id, ...queryForm });
    queryRows.value = result.rows ?? [];
  } finally {
    busy.value = false;
  }
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function onFiles(event) {
  const files = [...(event.target.files ?? [])];
  busy.value = true;
  try {
    for (const file of files) {
      const contentBase64 = await readAsBase64(file);
      await rpc('modality.assets.add', { name: file.name, mime: file.type, contentBase64 });
    }
    ElMessage.success(t('modality.assetsAdded', { count: files.length }));
    await load();
  } finally {
    busy.value = false;
    event.target.value = '';
  }
}

async function removeAsset(asset) {
  await rpc('modality.assets.remove', { id: asset.id });
  await load();
}

onMounted(load);
</script>

<template>
  <div class="page stack">
    <div class="grid">
      <section class="panel">
        <div class="panel__head">
          <span class="panel__title">{{ t('modality.sourceTitle') }}</span>
          <el-button size="small" :loading="busy" @click="addSource">{{ t('common.save') }}</el-button>
        </div>
        <div class="panel__body">
          <p class="mono-dim note">{{ t('modality.sourceNote') }}</p>
          <div class="form-grid">
            <label class="field"><span class="field__label">{{ t('modality.name') }}</span><el-input v-model="sourceForm.name" /></label>
            <label class="field"><span class="field__label">{{ t('modality.host') }}</span><el-input v-model="sourceForm.host" /></label>
            <label class="field"><span class="field__label">{{ t('modality.port') }}</span><el-input-number v-model="sourceForm.port" :min="1" :max="65535" /></label>
            <label class="field"><span class="field__label">{{ t('modality.database') }}</span><el-input v-model="sourceForm.database" /></label>
            <label class="field"><span class="field__label">{{ t('modality.user') }}</span><el-input v-model="sourceForm.user" /></label>
            <label class="field"><span class="field__label">{{ t('modality.password') }}</span><el-input v-model="sourceForm.password" type="password" show-password /></label>
            <label class="field"><span class="field__label">{{ t('modality.table') }}</span><el-input v-model="sourceForm.tsTable" /></label>
            <label class="field field--action"><span class="field__label">&nbsp;</span>
              <el-button :loading="busy" :disabled="sources.length === 0" @click="probe">
                {{ t('modality.probe') }}
              </el-button>
            </label>
          </div>
          <p v-if="probeResult" class="probe mono-dim">
            {{ probeResult.ok ? t('modality.probeOk', { version: probeResult.version }) : probeResult.reason }}
          </p>
          <p class="mono-dim note">{{ t('modality.savedSources', { count: sources.length }) }}</p>
        </div>
      </section>

      <section class="panel">
        <div class="panel__head">
          <span class="panel__title">{{ t('modality.ingestTitle') }}</span>
          <el-button size="small" :loading="busy" :disabled="sources.length === 0" @click="ingest">
            {{ t('modality.ingest') }}
          </el-button>
        </div>
        <div class="panel__body">
          <p class="mono-dim note">{{ t('modality.ingestNote') }}</p>
          <el-input v-model="pointsText" type="textarea" :rows="8" class="mono" />
        </div>
      </section>
    </div>

    <section class="panel">
      <div class="panel__head">
        <span class="panel__title">{{ t('modality.streamTitle') }}</span>
        <span class="pill pill--idle">{{ streams.length }}</span>
      </div>
      <div class="panel__body">
        <p v-if="streams.length === 0" class="mono-dim">{{ t('modality.empty') }}</p>
        <ul v-else class="items">
          <li v-for="stream in streams" :key="stream.id" class="item">
            <span class="item__name">{{ stream.entity_id }} / {{ stream.signal }}</span>
            <span class="mono-dim item__meta">
              {{ stream.entity_type }} · {{ stream.unit || '—' }} · {{ stream.sampling_hz || 0 }}Hz
              · {{ JSON.stringify(stream.tags) }}
            </span>
          </li>
        </ul>
        <div class="query">
          <el-input v-model="queryForm.entityId" :placeholder="t('modality.entityId')" />
          <el-input v-model="queryForm.signal" :placeholder="t('modality.signal')" />
          <el-input v-model="queryForm.from" :placeholder="t('modality.from')" />
          <el-input v-model="queryForm.to" :placeholder="t('modality.to')" />
          <el-button :loading="busy" :disabled="sources.length === 0" @click="query">{{ t('modality.query') }}</el-button>
        </div>
        <pre v-if="queryRows.length" class="result mono">{{ JSON.stringify(queryRows, null, 2) }}</pre>
      </div>
    </section>

    <section class="panel">
      <div class="panel__head">
        <span class="panel__title">{{ t('modality.assetTitle') }}</span>
        <label class="upload">
          {{ t('modality.upload') }}
          <input type="file" multiple :disabled="busy" @change="onFiles" />
        </label>
      </div>
      <div class="panel__body">
        <p class="mono-dim note">{{ t('modality.assetNote') }}</p>
        <p v-if="assets.length === 0" class="mono-dim">{{ t('modality.empty') }}</p>
        <ul v-else class="items">
          <li v-for="asset in assets" :key="asset.id" class="item">
            <span class="item__name">{{ asset.name }}</span>
            <span class="mono-dim item__meta">{{ asset.kind }} · {{ asset.mime }} · {{ asset.size }} B</span>
            <el-button size="small" text type="danger" @click="removeAsset(asset)">{{ t('common.delete') }}</el-button>
          </li>
        </ul>
      </div>
    </section>
  </div>
</template>

<style scoped>
.stack { display: grid; gap: var(--gutter); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: var(--gutter); align-items: start; }
.form-grid { display: flex; flex-wrap: wrap; gap: 10px; }
.form-grid > * { min-width: 160px; }
.field { display: grid; gap: 4px; }
.field__label { font-size: 11px; color: var(--text-faint); }
.field--action { align-self: end; }
.note { margin: 0 0 14px; font-size: 12.5px; line-height: 1.7; }
.probe { margin: 12px 0 0; }
.mono { font-family: var(--mono); }
.items { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.item { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 10px 12px; background: var(--ink-700); border: 1px solid var(--line-soft); border-radius: var(--radius-sm); }
.item__name { font-weight: 600; color: var(--text-strong); }
.item__meta { font-size: 12px; }
.query { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
.result { max-height: 260px; overflow: auto; padding: 12px; background: var(--ink-700); border: 1px solid var(--line-soft); border-radius: var(--radius-sm); font-size: 12px; }
.upload { cursor: pointer; font-size: 13px; color: var(--accent); }
.upload input { display: none; }
</style>
