<template>
  <article class="adminPage upstreamAccountPage">
    <div class="pageActions">
      <el-button size="small" text :icon="IconRefresh" :loading="loading" :disabled="loading" @click="load">{{ translate("刷新") }}</el-button>
    </div>
    <p class="pageDescription">{{ translate("查看已登录的 Toonflow 上游账号实际金额与近期消耗。团队成员调用平台模型时消耗该账号额度。") }}</p>
    <el-alert v-if="error" :title="error" type="error" :closable="false" showIcon />
    <section v-if="loaded && data && !data.configured" class="settingCard unconfigured">
      <p>{{ translate("尚未登录 Toonflow 账号，请先在「供应商管理」登录并同步模型。") }}</p>
      <routeLink :to="{ name: 'multiTenantProviders' }">{{ translate("前往供应商管理") }}</routeLink>
    </section>
    <template v-else-if="loaded && data?.configured">
      <div class="summaryGrid">
        <section class="infoCard" :aria-label="translate('本金余额')">
          <span class="cardLabel">{{ translate("本金余额") }}</span>
          <strong>{{ formatNumber(data.balance.totalPoints) }}</strong>
        </section>
        <section class="infoCard" :aria-label="translate('可用赠送金')">
          <span class="cardLabel">{{ translate("可用赠送金") }}</span>
          <strong>{{ formatNumber(data.balance.bonusBalance) }}</strong>
        </section>
        <section class="infoCard" :aria-label="translate('累计消费金额')">
          <span class="cardLabel">{{ translate("累计消费金额") }}</span>
          <strong>{{ formatNumber(data.balance.totalConsumption) }}</strong>
        </section>
      </div>
      <section v-if="data.usage" class="settingCard usageCard">
        <div class="usageHeader">
          <strong>{{ translate("用量概览（今日）") }}</strong>
          <span>{{ translate("API 请求次数") }} <b>{{ data.usage.summary.totalRequests }}</b></span>
          <span>{{ translate("消费金额") }} <b>{{ formatNumber(data.usage.summary.totalAmount) }}</b></span>
        </div>
      </section>
      <section class="settingSection">
        <div class="settingHeader"><h3>{{ translate("余额消耗趋势（最近 14 天）") }}</h3></div>
        <div class="settingCard">
          <el-table :data="dailyRows" rowKey="date" :emptyText="translate('暂无消耗记录')">
            <el-table-column :label="translate('日期')" prop="date" minWidth="120" />
            <el-table-column :label="translate('消耗金额')" minWidth="140" align="right">
              <template #default="{ row }"><span class="numberText">{{ formatNumber(row.total) }}</span></template>
            </el-table-column>
          </el-table>
        </div>
      </section>
      <section v-if="data.tasks" class="settingSection">
        <div class="settingHeader"><h3>{{ translate("最近任务记录") }}</h3></div>
        <div class="settingCard">
          <el-table :data="data.tasks.list" rowKey="id" :emptyText="translate('暂无任务记录')">
            <el-table-column :label="translate('时间')" minWidth="150">
              <template #default="{ row }"><span class="numberText">{{ formatTime(row.createdAt) }}</span></template>
            </el-table-column>
            <el-table-column :label="translate('模型')" minWidth="150" prop="modelName" />
            <el-table-column :label="translate('状态')" width="100">
              <template #default="{ row }">
                <el-tag :type="statusType(row.status)" size="small">{{ statusLabel(row.status) }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column :label="translate('金额')" minWidth="120" align="right">
              <template #default="{ row }"><span class="numberText">{{ row.amount === null ? "—" : formatNumber(row.amount) }}</span></template>
            </el-table-column>
            <el-table-column :label="translate('凭证')" minWidth="120">
              <template #default="{ row }">{{ row.keyName || "—" }}</template>
            </el-table-column>
          </el-table>
        </div>
      </section>
    </template>
  </article>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { locale, translate } from "@toonflow/i18n/vue";
import { IconRefresh } from "@tabler/icons-vue";
import { ElAlert, ElButton, ElTable, ElTableColumn, ElTag } from "element-plus";
import routeLink from "@toonflow/multi-tenant-scaffold/admin/routeLink";
import type { AdminRequest } from "@toonflow/multi-tenant-scaffold/admin/types";
import "element-plus/es/components/alert/style/css";
import "element-plus/es/components/button/style/css";
import "element-plus/es/components/table/style/css";
import "element-plus/es/components/table-column/style/css";
import "element-plus/es/components/tag/style/css";

type TaskRecord = {
  id: number; taskId: string; modelName: string; amount: number | null; duration: number | null; status: number;
  keyName: string; errorReason: string; createdAt: number;
};
type AccountData = { configured: false } | {
  configured: true;
  balance: { totalPoints: number; bonusBalance: number; totalConsumption: number; daily: { date: string; total: number }[] };
  usage: { summary: { totalRequests: number; totalAmount: number } } | null;
  tasks: { list: TaskRecord[]; total: number } | null;
};

const props = defineProps<{ request: AdminRequest }>();
const emit = defineEmits<{ sessionExpired: [] }>();
const controller = new AbortController();
const data = ref<AccountData>();
const loading = ref(false);
const loaded = ref(false);
const error = ref("");
const numberFormat = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 4 }));
const timeFormat = computed(() => new Intl.DateTimeFormat(locale.value, {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
}));
const dailyRows = computed(() => [...(data.value?.configured ? data.value.balance.daily : [])]
  .sort((left, right) => right.date.localeCompare(left.date)).slice(0, 14));

function formatNumber(value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) ? numberFormat.value.format(value) : "—";
}
function formatTime(value: number) {
  const date = new Date(value);
  return value > 0 && Number.isFinite(date.getTime()) ? timeFormat.value.format(date) : translate("未记录");
}
function statusLabel(status: number) {
  return ({ [-1]: translate("失败"), 1: translate("进行中"), 2: translate("已完成") } as Record<number, string>)[status] ?? status;
}
function statusType(status: number) {
  return status === 2 ? "success" : status === -1 ? "danger" : status === 1 ? "warning" : "info";
}
async function load() {
  loading.value = true;
  error.value = "";
  try {
    data.value = await props.request<AccountData>({ method: "GET", url: "/api/multiTenant/models/account", signal: controller.signal });
    loaded.value = true;
  } catch (cause) {
    if (controller.signal.aborted) return;
    if ((cause as { status?: number } | null)?.status === 401) emit("sessionExpired");
    else error.value = cause instanceof Error ? cause.message : translate("读取上游账号失败，请稍后重试");
  } finally { loading.value = false; }
}
onMounted(load);
onBeforeUnmount(() => controller.abort());
</script>

<style lang="scss" scoped>
.upstreamAccountPage {
  .unconfigured {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 16px;
    color: var(--el-text-color-regular);
    p { margin: 0; }
  }
  .summaryGrid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }
  .infoCard {
    display: flex;
    flex-direction: column;
    gap: 6px;
    .cardLabel { color: var(--el-text-color-secondary); font-size: 13px; }
    strong { font-size: 22px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  }
  .usageCard {
    padding: 14px 16px;
    .usageHeader {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 16px;
      color: var(--el-text-color-regular);
      font-size: 13px;
      b { color: var(--el-text-color-primary); font-variant-numeric: tabular-nums; }
    }
  }
  .numberText { font-variant-numeric: tabular-nums; white-space: nowrap; }
  @media (max-width: 700px) {
    .summaryGrid { grid-template-columns: 1fr; }
  }
}
</style>
