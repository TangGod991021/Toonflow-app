import { z } from "zod";
import { billingUnit } from "./config";
import { openBillingStore } from "./tables";
import { calculateModelPrice, resolveModelPrice } from "./pricing";
import { officialPriceWithMultiplier } from "./officialPrice";
import {
  activeModelPrice, clearPriceSchema, formatModelPrice, modelPriceSchema, pricePolicySchema, productTypeSchema, savePricePolicySchema, savePriceSchema,
} from "./priceConfig";
import type {
  ClearPrice, ModelUsage, PricePlan, PricePolicySnapshot, Product, ProductPrice, SavePrice, SavePricePolicy,
} from "./priceConfig";
import type { BillingService, PayerProof } from "./index";
import { generationStatsQuerySchema } from "./config";
import type { BillingSettlement, GenerationStatRow, GenerationStats, GenerationStatsGranularity, GenerationStatsQuery } from "./config";

type Route = Pick<Product, "id" | "type">;
type ModelRequest = {
  userId: string; requestId: string; requestHash: string; recoverExisting?: boolean;
  verifyPayer?: (transaction: unknown) => Promise<PayerProof | void>;
  route: Route & { label: string }; revision: number; terms: unknown; payload: unknown; usage: ModelUsage;
};
type Outcome = { kind: "usage"; usage: ModelUsage } | { kind: "notSubmitted" | "unknown" }
  | { kind: "rejected" | "failed" | "cancelled"; delivered: boolean };
type Settlement = BillingSettlement | { status: "held" };
const chargeDetailsSchema = z.strictObject({
  routeId: z.uuid(), label: z.string().trim().min(1).max(128), type: productTypeSchema,
  revision: z.number().int().positive().max(2147483647), salePrice: modelPriceSchema,
});

function fail(message: string, status: number): never { throw Object.assign(new Error(message), { status }); }

// 统计按服务器本地时间分桶：周从周一开始，月从 1 号开始。
function statsBucketStart(time: number, granularity: GenerationStatsGranularity) {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  if (granularity === "week") date.setDate(date.getDate() - (date.getDay() + 6) % 7);
  else if (granularity === "month") date.setDate(1);
  return date;
}
function statsBucketLabel(date: Date, granularity: GenerationStatsGranularity) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return granularity === "month" ? `${date.getFullYear()}-${month}` : `${date.getFullYear()}-${month}-${String(date.getDate()).padStart(2, "0")}`;
}
function roundSeconds(value: number) { return Math.round(value * 1000) / 1000; }

// 模型只提供可信的路由编号、请求和用量。定价、迁移、预占和结算都在账务中，不导入模型包。
export function createModelBilling(dataDirectory: string, wallet: BillingService, options: {
  translate(text: string, values?: Record<string, unknown>): string;
  products(): Promise<Product[]>;
  legacyPrices(): Promise<(Route & { price: unknown })[]>;
}) {
  async function database() { return await openBillingStore(dataDirectory) ?? fail("账务数据源不可用", 503); }
  async function readPolicy(db: Awaited<ReturnType<typeof openBillingStore>> = undefined): Promise<PricePolicySnapshot> {
    const store = db ?? await database();
    const record = await store.getPricePolicy();
    if (!record) return { multiplier: "1", revision: 0 };
    const parsed = pricePolicySchema.safeParse(record.configuration);
    if (!parsed.success) fail("价格倍率配置无效，请检查数据库记录", 503);
    return { ...parsed.data, revision: record.revision };
  }
  const publicProduct = (product: Product) => {
    const { official: _official, ...rest } = product;
    return rest;
  };
  // 有效售价：管理员手动保存的售价优先；没有手动售价的路由按官方价 × 站级倍率实时生成。
  async function prices(routes: Route[]): Promise<Map<string, { price: PricePlan; revision: number; auto: boolean }>> {
    if (!routes.length) return new Map();
    const db = await database();
    const requested = new Map(routes.map(route => [route.id, route.type]));
    const ids = [...requested.keys()];
    const read = async () => new Map((await db.listModelPrices(ids))
      .filter(row => requested.get(row.routeId) === row.type)
      .map(row => {
        const { price } = savePriceSchema.parse({ routeId: row.routeId, type: row.type, price: row.price, expectedRevision: 0 });
        return [row.routeId, { price, revision: row.revision, auto: false }];
      }));
    const stored = await read();
    // 旧配置的价格只迁入一次。即使两个实例同时迁移，插入冲突也不会覆盖管理员的新价格。
    if (stored.size < requested.size) {
      let migrated = false;
      for (const item of await options.legacyPrices()) {
        if (stored.has(item.id) || requested.get(item.id) !== item.type) continue;
        const { price } = savePriceSchema.parse({ routeId: item.id, type: item.type, price: item.price, expectedRevision: 0 });
        await db.writeModelPrice(item.id, item.type, price, 0);
        migrated = true;
      }
      if (migrated) for (const [id, entry] of await read()) stored.set(id, entry);
    }
    const missing = routes.filter(route => !stored.has(route.id));
    if (missing.length) {
      const [products, policy] = await Promise.all([options.products(), readPolicy(db)]);
      for (const route of missing) {
        const product = products.find(item => item.id === route.id && item.type === route.type);
        const converted = officialPriceWithMultiplier(product?.official, policy.multiplier, product?.type);
        const compatible = converted && savePriceSchema.safeParse({ routeId: route.id, type: route.type, price: converted.price, expectedRevision: 0 }).success;
        if (converted && compatible) stored.set(route.id, { price: converted.price, revision: 0, auto: true });
      }
    }
    return stored;
  }

  return {
    assertNoReservations: wallet.assertNoReservations,
    getCharge: wallet.getCharge,
    async list(): Promise<ProductPrice[]> {
      const products = await options.products();
      const [current, policy] = await Promise.all([prices(products), readPolicy()]);
      return products.map(product => {
        const entry = current.get(product.id);
        const converted = officialPriceWithMultiplier(product.official, policy.multiplier, product.type);
        const official = converted && savePriceSchema.safeParse({ routeId: product.id, type: product.type, price: converted.price, expectedRevision: 0 }).success
          ? converted.officialPrice : undefined;
        return {
          ...publicProduct(product), revision: entry?.revision ?? 0,
          ...(entry ? { price: entry.price, auto: entry.auto } : {}),
          ...(official ? { officialPrice: official } : {}),
        };
      });
    },
    async save(input: SavePrice) {
      const value = savePriceSchema.parse(input);
      const route = (await options.products()).find(item => item.id === value.routeId && item.type === value.type);
      if (!route) fail("模型路由已变更，请刷新后再设置售价", 409);
      await prices([route]);
      const db = await database();
      if (!await db.writeModelPrice(route.id, route.type, value.price, value.expectedRevision)) fail("售价已变更，请刷新后重试", 409);
      const policy = await readPolicy(db);
      const official = officialPriceWithMultiplier(route.official, policy.multiplier, route.type)?.officialPrice;
      return { ...publicProduct(route), price: value.price, revision: value.expectedRevision + 1, auto: false, ...(official ? { officialPrice: official } : {}) };
    },
    // 恢复跟随官方价：删除手动售价后改按官方价与倍率生效；没有官方价的路由恢复后不会开放给成员。
    async clear(input: ClearPrice) {
      const value = clearPriceSchema.parse(input);
      const route = (await options.products()).find(item => item.id === value.routeId && item.type === value.type);
      if (!route) fail("模型路由已变更，请刷新后再设置售价", 409);
      const db = await database();
      if (!await db.deleteModelPrice(route.id, route.type, value.expectedRevision)) fail("售价已变更，请刷新后重试", 409);
      return { routeId: route.id, type: route.type };
    },
    readPolicy(): Promise<PricePolicySnapshot> {
      return readPolicy();
    },
    async savePolicy(input: SavePricePolicy): Promise<PricePolicySnapshot> {
      const value = savePricePolicySchema.parse(input);
      const db = await database();
      const current = await readPolicy(db);
      if (current.revision !== value.expectedRevision) fail("价格倍率已变更，请重新加载后再保存", 409);
      if (!await db.writePricePolicy({ multiplier: value.multiplier }, value.expectedRevision)) fail("价格倍率已变更，请重新加载后再保存", 409);
      return { multiplier: value.multiplier, revision: value.expectedRevision + 1 };
    },
    // 后台生成统计：只统计已结算的视频模型任务，按时间桶、厂商、模型汇总平均服务端耗时与平均视频时长。
    async generationStats(input: GenerationStatsQuery): Promise<GenerationStats> {
      const value = generationStatsQuerySchema.parse(input);
      const db = await database();
      const [charges, products] = await Promise.all([db.listSettledModelCharges(value.start, value.end), options.products()]);
      // 旧记录未保存实际转发目标时，用当前路由的厂商回退归因。
      const routeProviders = new Map(products.map(product => [product.id, product.providerId ?? ""]));
      const groups = new Map<string, { bucket: string; providerId: string; model: string; count: number; elapsedMs: number; videoSeconds: number; videoSamples: number }>();
      let totalCount = 0, totalElapsedMs = 0, totalVideoSeconds = 0, videoSamples = 0;
      for (const charge of charges) {
        if (charge.details.type !== "video") continue;
        const usage = charge.usage ?? {};
        const providerId = typeof usage.providerId === "string" && usage.providerId.trim()
          ? usage.providerId.trim()
          : typeof charge.details.routeId === "string" ? routeProviders.get(charge.details.routeId) ?? "" : "";
        const model = typeof charge.details.label === "string" && charge.details.label.trim()
          ? charge.details.label.trim()
          : typeof usage.upstreamModelId === "string" ? usage.upstreamModelId.trim() : "";
        const elapsedMs = Math.max(0, charge.updatedAt - charge.createdAt);
        const videoSeconds = typeof usage.seconds === "number" && Number.isFinite(usage.seconds) && usage.seconds > 0 ? usage.seconds : undefined;
        const bucket = statsBucketLabel(statsBucketStart(charge.createdAt, value.granularity), value.granularity);
        const key = JSON.stringify([bucket, providerId, model]);
        const group = groups.get(key) ?? { bucket, providerId, model, count: 0, elapsedMs: 0, videoSeconds: 0, videoSamples: 0 };
        group.count++;
        group.elapsedMs += elapsedMs;
        totalCount++;
        totalElapsedMs += elapsedMs;
        if (videoSeconds !== undefined) {
          group.videoSeconds += videoSeconds;
          group.videoSamples++;
          totalVideoSeconds += videoSeconds;
          videoSamples++;
        }
        groups.set(key, group);
      }
      const rows: GenerationStatRow[] = [...groups.values()].map(group => ({
        bucket: group.bucket, providerId: group.providerId, model: group.model, count: group.count,
        avgElapsedSeconds: roundSeconds(group.elapsedMs / 1000 / group.count),
        avgVideoSeconds: group.videoSamples ? roundSeconds(group.videoSeconds / group.videoSamples) : null,
      })).sort((left, right) => right.bucket.localeCompare(left.bucket)
        || left.providerId.localeCompare(right.providerId) || left.model.localeCompare(right.model));
      return {
        granularity: value.granularity, start: value.start, end: value.end, totalCount,
        avgElapsedSeconds: totalCount ? roundSeconds(totalElapsedMs / 1000 / totalCount) : null,
        avgVideoSeconds: videoSamples ? roundSeconds(totalVideoSeconds / videoSamples) : null,
        rows,
      };
    },
    async terms(routes: Route[]) {
      const stored = await prices(routes);
      // 目录、报价和执行快照只传本次生效的价目，跨时段结算和恢复时不再选价。
      const now = Date.now();
      return new Map([...stored].map(([id, { price }]) => {
        const value = activeModelPrice(price, now);
        const label = formatModelPrice(value, options.translate, billingUnit);
        return [id, { value, label: price.mode === "scheduled" ? `${options.translate("分时计价")} · ${label}` : label }];
      }));
    },
    quote(terms: unknown, usage: ModelUsage, payload: unknown, phase: "reserve" | "settle") {
      const amount = calculateModelPrice(resolveModelPrice(modelPriceSchema.parse(terms), payload, usage), usage, phase);
      return amount && { ...amount, unit: billingUnit };
    },
    async before(input: ModelRequest) {
      const salePrice = resolveModelPrice(modelPriceSchema.parse(input.terms), input.payload, input.usage);
      const reserved = calculateModelPrice(salePrice, input.usage, "reserve");
      if (!reserved) fail("无法确定本次请求的计费用量", 400);
      const details = chargeDetailsSchema.parse({ routeId: input.route.id, label: input.route.label, type: input.route.type, revision: input.revision, salePrice });
      // 付款方只接受宿主传入的服务端字段，供应商参数和客户端请求体不能指定钱包。
      return wallet.reserve({ userId: input.userId, requestId: input.requestId, requestHash: input.requestHash, amount: reserved.amount,
        details: JSON.parse(JSON.stringify(details)), recoverExisting: input.recoverExisting }, input.verifyPayer);
    },
    async claimSubmission(chargeId: string, userId: string, previous?: string) {
      return (await database()).claimSubmission(chargeId, userId, previous);
    },
    async after(chargeId: string, userId: string, evidence: Outcome, missingOkay = false, submissionId?: string): Promise<Settlement | undefined> {
      const canRelease = evidence.kind === "notSubmitted" || (evidence.kind === "rejected" || evidence.kind === "failed") && !evidence.delivered;
      try {
        const current = await wallet.getCharge(chargeId, userId);
        // 迟到的取消或残缺用量不能改变已经确认的实扣金额和封顶标记。
        if (current.status !== "reserved") return { amount: current.amount, status: current.status, capped: current.capped };
        if (evidence.kind === "usage") {
          const details = chargeDetailsSchema.safeParse(current.details);
          if (!details.success) fail("计费记录无效，请联系管理员", 503);
          const actual = calculateModelPrice(details.data.salePrice, evidence.usage, "settle");
          if (!actual) fail("无法确定本次请求的实际计费用量", 400);
          return wallet.settle(chargeId, userId, { amount: actual.amount, usage: evidence.usage }, submissionId);
        }
        if (!canRelease) return { status: "held" };
        await wallet.release(chargeId, userId, undefined, submissionId);
        const terminal = await wallet.getCharge(chargeId, userId);
        return terminal.status === "reserved" ? { status: "held" } : { amount: terminal.amount, status: terminal.status, capped: terminal.capped };
      } catch (cause) {
        if (canRelease && missingOkay && (cause as { status?: number } | null)?.status === 404) return undefined;
        throw cause;
      }
    },
  };
}
