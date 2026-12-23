import type { Request } from "express";
import { hasActiveAgentRuns } from "@toonflow/multi-tenant-scaffold/host/agent/runtime/sessions";
import { getChannel } from "@toonflow/multi-tenant-scaffold/host/utils/channel";
import type { LoginParams } from "@toonflow/multi-tenant-scaffold/host/utils/channel";
import { hasActiveTasks } from "@toonflow/multi-tenant-scaffold/host/utils/media/tasks";
import { getTargetKey } from "../config";
import type { ModelProvider, ModelRoute } from "../config";
import type { PlatformModels } from "@toonflow/multi-tenant-scaffold/host/utils/ai/platformModels";
import { requireAdmin } from "@toonflow/multi-tenant-scaffold/host/control";
import type { HostModule } from "@toonflow/multi-tenant-scaffold/host/control";
import { modelGateway } from "./gateway";
import { withMediaMetadata } from "./providerAdapters";

// 只向宿主公开可定价的目录，不含供应商或密钥。旧数据只用于迁移。
export async function listProducts() {
  return modelGateway.productDirectory();
}
export const legacyPrices = modelGateway.legacyPrices;

// 上游 Toonflow 账号的实际金额与近期消耗，只读展示给后台，不修改账号或发起付款。
export async function getCloudAccount(req: Request) {
  requireAdmin(req);
  const token = await modelGateway.cloudAccountToken();
  if (!token) return { configured: false as const };
  const channel = getChannel();
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  // 余额是主要信息；用量统计或任务记录暂时读取失败时仍显示余额。
  const [balance, usage, tasks] = await Promise.allSettled([
    channel.getPreviewData({ token }),
    channel.getUsageStatistics({ startTime: start.getTime(), finishTime: Date.now(), groupBy: "model" }, { token }),
    channel.getTaskRecords({ page: 1, limit: 20 }, { token }),
  ]);
  if (balance.status === "rejected") {
    const status = (balance.reason as { status?: number } | null)?.status;
    if (status === 401 || status === 403) throw Object.assign(new Error("Toonflow 账号授权无效，请重新登录"), { status: 400 });
    throw balance.reason;
  }
  return {
    configured: true as const,
    balance: balance.value,
    usage: usage.status === "fulfilled" ? usage.value : null,
    tasks: tasks.status === "fulfilled" ? tasks.value : null,
  };
}

export async function getModelRouting(req: Request) {
  requireAdmin(req);
  return withMediaMetadata(async () => {
    await modelGateway.ensureCloudFresh();
    return modelGateway.adminRouting(await modelGateway.read());
  });
}

export async function getAvailableModels(req: Request) {
  requireAdmin(req);
  return withMediaMetadata(modelGateway.available);
}

// 各转发目标的熔断状态（所有实例共用），后台在路由卡片和图谱上显示。
export async function getModelCircuits(req: Request) {
  requireAdmin(req);
  return modelGateway.circuits();
}

export async function saveModelRouting(req: Request, input: ModelRoute[], expectedRevision: number) {
  requireAdmin(req);
  return withMediaMetadata(async () => modelGateway.adminRouting(await modelGateway.save(input, expectedRevision)));
}

async function loginCloud(credentials: LoginParams, signal: AbortSignal) {
  try {
    const { token } = await getChannel().login(credentials, { signal });
    return token;
  } catch (cause) {
    if (signal.aborted) throw Object.assign(new Error("请求已取消"), { status: 499 });
    const status = (cause as { status?: number })?.status;
    // 上游账号登录失败不能触发管理后台的会话退出。
    if (status === 429) throw Object.assign(new Error("Toonflow 登录过于频繁，请稍后重试"), { status });
    if (status && status >= 400 && status < 500) {
      throw Object.assign(new Error("Toonflow 登录失败，请检查账号、密码和图形验证码"), { status: 400 });
    }
    throw Object.assign(new Error("暂时无法登录 Toonflow，请稍后重试"), { status: 502 });
  }
}

export async function configureModelCloud(req: Request, credentials: LoginParams | undefined, expectedRevision: number, signal: AbortSignal) {
  requireAdmin(req);
  return modelGateway.configureCloud(credentials && (() => loginCloud(credentials, signal)), expectedRevision, signal);
}

export async function getModelProviders(req: Request) {
  requireAdmin(req);
  return modelGateway.getProviders();
}

export async function saveModelProviders(req: Request, providers: ModelProvider[], expectedRevision: number) {
  requireAdmin(req);
  return modelGateway.saveProviders(providers, expectedRevision);
}

export async function inspectModelProvider(req: Request, kind: ModelProvider["kind"], source: string, config: ModelProvider["config"], models?: unknown) {
  requireAdmin(req);
  return modelGateway.inspectProvider(kind, source, config, models);
}

// 文本与媒体生成、对话共用同一网关。宿主从当前版本的导出中读取，不写跨版本单例。
export const platformModelService = {
  targetKey: getTargetKey,
  resolve: modelGateway.resolve, currentTerms: modelGateway.currentTerms,
  textCatalog: onEmpty => modelGateway.catalog(["text"], onEmpty),
  mediaCatalog: onEmpty => withMediaMetadata(() => modelGateway.catalog(["image", "video", "audio"], onEmpty)),
  quote: modelGateway.quote, quoteRequest: modelGateway.quoteRequest,
  capture: modelGateway.capture, reserveSnapshot: modelGateway.reserveSnapshot, finalize: modelGateway.finalize, getCharge: modelGateway.getCharge,
  claimSubmission: modelGateway.claimSubmission,
  run: modelGateway.run, orderAttempts: execution => modelGateway.orderAttempts<"image">(execution), beginAttempt: modelGateway.beginAttempt,
  succeedAttempt: modelGateway.succeedAttempt, failAttempt: modelGateway.failAttempt,
} satisfies PlatformModels<ModelRoute>;

export default {
  emits: ["model.request", "model.finalized"],
  memberFeatures: ["models.catalog"],
  name: modelGateway.name, access: modelGateway.access, prepare: () => modelGateway.prepare(),
  async beforeUnload() {
    if (hasActiveTasks() || hasActiveAgentRuns()) {
      throw Object.assign(new Error("还有进行中的媒体任务或对话，请完成后再切换模型服务"), { status: 409 });
    }
    await modelGateway.beforeUnload();
  },
  hostAccess: {
    // 平台模型目录：页面外壳启动要读，管理员与成员都能读。
    shared: ["GET /api/ai/models", "GET /api/ai/media/models"],
    // 成员的模型调用：文本生成、媒体报价与生成、本人任务的状态与取消。
    user: ["generate", "media/price", "media/generate", "media/tasks/status", "media/tasks/cancel"].map(name => `POST /api/ai/${name}`),
  },
} satisfies HostModule;
