<template>
  <article class="adminPage generationStatsPage">
    <p class="pageDescription">{{ translate("按天、周或月汇总已结算视频任务的生成耗时，可按厂商与模型查看，用于监控上游生成速度。") }}</p>
    <section class="settingCard">
      <div class="toolbar statsToolbar">
        <el-segmented v-model="granularity" :options="granularityOptions" :disabled="loading" :ariaLabel="translate('统计粒度')" @change="load" />
        <el-select v-model="rangeDays" class="rangeSelect" :disabled="loading" :aria-label="translate('统计范围')" @change="load">
          <el-option v-for="item in rangeOptions" :key="item.value" :value="item.value" :label="item.label" />
        </el-select>
        <el-button class="toolbarEnd" :icon="IconRefresh" :loading="loading" :disabled="loading" @click="load">{{ translate("刷新") }}</el-button>
      </div>
      <el-alert v-if="error" :title="error" type="error" :closable="false" showIcon />
      <div v-if="stats" class="summaryRow">
        <span>{{ translate("任务数") }} <b>{{ stats.totalCount }}</b></span>
        <span>{{ translate("平均生成耗时") }} <b>{{ formatDuration(stats.avgElapsedSeconds) }}</b></span>
        <span>{{ translate("平均视频时长") }} <b>{{ formatDuration(stats.avgVideoSeconds) }}</b></span>
      </div>
      <el-table v-loading="loading" :data="rows" rowKey="rowKey" :emptyText="translate('暂无已结算的视频生成记录')">
        <el-table-column :label="translate('时间')" prop="bucket" minWidth="120" />
        <el-table-column :label="translate('厂商')" minWidth="130">
          <template #default="{ row }">{{ providerLabel(row.providerId) }}</template>
        </el-table-column>
        <el-table-column :label="translate('模型')" prop="model" minWidth="160" />
        <el-table-column :label="translate('任务数')" prop="count" width="90" align="right" />
        <el-table-column :label="translate('平均生成耗时')" minWidth="140" align="right">
          <template #default="{ row }"><span class="numberText">{{ formatDuration(row.avgElapsedSeconds) }}</span></template>
        </el-table-column>
        <el-table-column :label="translate('平均视频时长')" minWidth="140" align="right">
          <template #default="{ row }"><span class="numberText">{{ formatDuration(row.avgVideoSeconds) }}</span></template>
        </el-table-column>
      </el-table>
    </section>
  </article>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { translate } from "@toonflow/i18n/vue";
import { IconRefresh } from "@tabler/icons-vue";
import { ElAlert, ElButton, ElOption, ElSegmented, ElSelect, ElTable, ElTableColumn, vLoading } from "element-plus";
import type { AdminRequest } from "@toonflow/multi-tenant-scaffold/admin/types";
import type { GenerationStats, GenerationStatsGranularity } from "../config";
import "element-plus/es/components/alert/style/css";
import "element-plus/es/components/button/style/css";
import "element-plus/es/components/loading/style/css";
import "element-plus/es/components/option/style/css";
import "element-plus/es/components/segmented/style/css";
import "element-plus/es/components/select/style/css";
import "element-plus/es/components/table/style/css";
import "element-plus/es/components/table-column/style/css";

const props = defineProps<{ request: AdminRequest }>();
const emit = defineEmits<{ sessionExpired: [] }>();
const controller = new AbortController();
const granularity = ref<GenerationStatsGranularity>("day");
const rangeDays = ref(30);
const loading = ref(false);
const error = ref("");
const stats = ref<GenerationStats>();
const granularityOptions = computed(() => [
  { label: translate("按天"), value: "day" },
  { label: translate("按周"), value: "week" },
  { label: translate("按月"), value: "month" },
]);
const rangeOptions = computed(() => [
  { value: 7, label: translate("最近 7 天") },
  { value: 30, label: translate("最近 30 天") },
  { value: 90, label: translate("最近 90 天") },
  { value: 365, label: translate("最近 1 年") },
]);
const rows = computed(() => (stats.value?.rows ?? []).map((row, index) => ({ ...row, rowKey: `${row.bucket}|${row.providerId}|${row.model}|${index}` })));

function providerLabel(providerId: string) {
  if (!providerId) return translate("未记录");
  return providerId.toLowerCase() === "toonflow" ? "Toonflow" : providerId;
}
function formatDuration(seconds: number | null | undefined) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return rest >= 0.05 ? `${minutes} 分 ${rest.toFixed(0)} 秒` : `${minutes} 分`;
}
async function load() {
  if (loading.value) return;
  loading.value = true;
  error.value = "";
  try {
    const end = Date.now();
    const start = new Date(end - rangeDays.value * 24 * 60 * 60 * 1000);
    start.setHours(0, 0, 0, 0);
    const result = await props.request<GenerationStats>({
      method: "GET", url: "/api/multiTenant/billing/stats", signal: controller.signal,
      params: { granularity: granularity.value, start: start.getTime(), end },
    });
    if (!controller.signal.aborted) stats.value = result;
  } catch (cause) {
    if (controller.signal.aborted) return;
    if ((cause as { status?: number } | null)?.status === 401) emit("sessionExpired");
    else error.value = cause instanceof Error ? cause.message : translate("读取生成统计失败，请重试");
  } finally { loading.value = false; }
}
onMounted(load);
onBeforeUnmount(() => controller.abort());
</script>

<style lang="scss" scoped>
.generationStatsPage {
  .toolbar { .rangeSelect { width: 140px; } }
  .summaryRow {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 24px;
    margin: 12px 0;
    color: var(--el-text-color-secondary);
    font-size: 13px;
    b { color: var(--el-text-color-primary); font-variant-numeric: tabular-nums; }
  }
  .numberText { font-variant-numeric: tabular-nums; white-space: nowrap; }
}
</style>
