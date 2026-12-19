import { dirname } from "node:path";
import { createModelGateway, type ModelBilling, type ModelGatewayOptions } from "../index";
import conf from "@toonflow/multi-tenant-scaffold/host/utils/conf";
import { getCapability, hasCapability, notifyEvent, runEvent } from "@toonflow/multi-tenant-scaffold/host/registry";
import { cloudSchema, loadModelCloud, modelAdapters } from "./modelAdapters";
import type { Cloud, ModelCapabilities, ModelUpstreams } from "./modelAdapters";
import { providerAdapters } from "./providerAdapters";
import { isEnabled } from "@toonflow/multi-tenant-scaffold/host/mode";
import type { CloudModelRoute, OfficialModelPricing } from "../types";

type Payer = NonNullable<ModelGatewayOptions<ModelUpstreams, ModelCapabilities, Cloud>["payer"]>;

function normalizePublicId(value: string) {
  return value.trim().replace(/[^a-zA-Z0-9._:-]+/g, "-").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 128);
}
function cloudRoutes(cloud: Cloud): CloudModelRoute[] {
  return [
    ...cloud.language.models.map(model => ({ publicId: normalizePublicId(model.id), label: model.label || model.id, type: "text" as const, upstreamModelId: model.id })),
    ...cloud.mediaModels.map(model => ({ publicId: normalizePublicId(model.id), label: model.label || model.id, type: model.type, upstreamModelId: model.id })),
  ].filter(item => item.publicId);
}
function cloudPricing(cloud: Cloud): OfficialModelPricing[] {
  return cloud.officialPricing.map(item => ({ model: item.model, type: item.type, priceUnit: item.priceUnit, billing: item.billing }));
}

// 只认宿主在当前请求中选定的版本。未安装时平台承担成本，已安装却缺少契约时拒绝发起调用。
function currentBilling() {
  if (!hasCapability("wallet.service")) return undefined;
  const billing = getCapability<{ modelBilling: ModelBilling }>("wallet.service")?.modelBilling;
  if (!billing || [billing.terms, billing.quote, billing.before, billing.claimSubmission, billing.after, billing.getCharge, billing.assertNoReservations].some(method => typeof method !== "function")) {
    throw Object.assign(new Error("账务服务暂不可用，请联系管理员"), { status: 503 });
  }
  return billing;
}

export const modelGateway = createModelGateway<ModelUpstreams, ModelCapabilities, Cloud>(dirname(conf.path), {
  enabled: isEnabled,
  billing: currentBilling,
  runEvent,
  notifyEvent,
  async payer(userId, projectId) {
    const workspace = getCapability<{ ownership: { payer: Payer } }>("workspace.projects");
    if (!workspace) throw Object.assign(new Error("无法核对项目归属"), { status: 503 });
    return workspace.ownership.payer(userId, projectId);
  },
  adapters: modelAdapters,
  cloud: { parse: value => cloudSchema.parse(value), load: loadModelCloud, catalog: cloudRoutes, pricing: cloudPricing },
  providers: providerAdapters,
});
