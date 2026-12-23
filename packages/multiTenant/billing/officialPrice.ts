import { z } from "zod";
import { modelPriceSchema, pricePlanSchema, priceMultiplierSchema } from "./priceConfig";
import type { ModelPrice, PricePlan, PriceRuleCondition } from "./priceConfig";

// 把 Toonflow 官方模型的计费数据换算成本站的计价方案，并按站级倍率生成成员售价。
// 官方数据由模型模块同步进云端配置，这里只接收原始计费字段，不读取上游凭据。
const stepSchema = z.looseObject({
  inputMinTokens: z.number().int().nonnegative(), inputMaxTokens: z.number().int().positive(),
  outputMinTokens: z.number().int().nonnegative(), outputMaxTokens: z.number().int().nonnegative(),
  inputPrice: z.number().nonnegative(), outputPrice: z.number().nonnegative(),
});
const periodSchema = z.looseObject({
  type: z.string(), weekdays: z.array(z.number().int().min(0).max(7)), startTime: z.string(), endTime: z.string(),
  cacheRead: z.number().nonnegative().optional(), cacheWrite: z.number().nonnegative().optional(),
  steps: z.array(stepSchema),
});
const upstreamConditionSchema = z.looseObject({
  field: z.string().min(1).max(160),
  op: z.string().min(1).max(32),
  value: z.unknown().optional(),
  source: z.string().optional(),
  aggregate: z.unknown().optional(),
});
const upstreamRulePlanSchema = z.looseObject({
  conditions: z.array(upstreamConditionSchema).max(64).default([]),
  price: z.number().nonnegative(),
  multiply_by: z.string().optional(),
});
const upstreamRuleSchema = z.looseObject({
  multiply_by: z.string().optional(),
  multiply_divisor: z.number().positive().optional(),
  plans: z.array(upstreamRulePlanSchema).min(1).max(1000),
  extra: z.array(z.unknown()).max(100).optional(),
});
const officialSchema = z.looseObject({
  priceUnit: z.string().max(64).optional(),
  billing: z.looseObject({
    type: z.number().int(),
    tokenUnit: z.number().positive().optional(),
    inputPrice: z.number().nonnegative().optional(),
    outputPrice: z.number().nonnegative().optional(),
    fixedPrice: z.number().nonnegative().optional(),
    steps: z.array(stepSchema).optional(),
    periods: z.array(periodSchema).optional(),
    idleSteps: z.array(stepSchema).optional(),
    idleCacheRead: z.number().nonnegative().optional(),
    idleCacheWrite: z.number().nonnegative().optional(),
    rule: z.unknown().optional(),
  }),
});

export type OfficialPriceLike = { priceUnit?: string; billing: Record<string, unknown> };

const maxAmountMicros = 1000000000n * 1000000n;

function toAmount(value: number): string | null {
  if (!Number.isFinite(value) || value < 0 || value > 999999999.999999) return null;
  const [whole, fraction = ""] = value.toFixed(6).split(".");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole!;
}

function rates(inputPrice: number, outputPrice: number, cacheRead = 0, cacheWrite = 0) {
  const input = toAmount(inputPrice);
  const output = toAmount(outputPrice);
  const read = toAmount(cacheRead);
  const write = toAmount(cacheWrite);
  return input !== null && output !== null && read !== null && write !== null ? { input, output, cacheRead: read, cacheWrite: write } : null;
}

function parseMicros(value: string) {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole = "0", fraction = ""] = value.split(".");
  const micros = BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, "0"));
  return micros <= maxAmountMicros ? micros : null;
}

function formatMicros(micros: bigint) {
  const whole = micros / 1000000n;
  const fraction = (micros % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function scaleAmount(value: string, multiplier: bigint) {
  const micros = parseMicros(value);
  if (micros === null) return null;
  // 费率最多保留六位小数，四舍五入到微单位。
  const scaled = (micros * multiplier + 500000n) / 1000000n;
  return scaled <= maxAmountMicros ? formatMicros(scaled) : null;
}

function scalePrice(price: ModelPrice, multiplier: bigint): ModelPrice | null {
  if (price.mode === "perMillionTokens") {
    const input = scaleAmount(price.input, multiplier);
    const output = scaleAmount(price.output, multiplier);
    const cacheRead = scaleAmount(price.cacheRead, multiplier);
    const cacheWrite = scaleAmount(price.cacheWrite, multiplier);
    return input !== null && output !== null && cacheRead !== null && cacheWrite !== null
      ? { mode: "perMillionTokens", input, output, cacheRead, cacheWrite } : null;
  }
  if (price.mode === "tieredTokens") {
    const tiers: Extract<ModelPrice, { mode: "tieredTokens" }>["tiers"] = [];
    for (const tier of price.tiers) {
      const input = scaleAmount(tier.input, multiplier);
      const output = scaleAmount(tier.output, multiplier);
      const cacheRead = scaleAmount(tier.cacheRead, multiplier);
      const cacheWrite = scaleAmount(tier.cacheWrite, multiplier);
      if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
      tiers.push({ upTo: tier.upTo, input, output, cacheRead, cacheWrite });
    }
    return { mode: "tieredTokens", tiers };
  }
  if (price.mode === "rule") {
    const plans: Extract<ModelPrice, { mode: "rule" }>["plans"] = [];
    for (const plan of price.plans) {
      const amount = scaleAmount(plan.amount, multiplier);
      if (amount === null) return null;
      plans.push({ ...plan, amount });
    }
    const fallback = price.fallback === null ? null : scaleAmount(price.fallback, multiplier);
    if (price.fallback !== null && fallback === null) return null;
    return { ...price, plans, fallback };
  }
  const amount = scaleAmount(price.amount, multiplier);
  return amount === null ? null : { ...price, amount };
}

export function scalePricePlan(plan: PricePlan, multiplier: string): PricePlan | null {
  const factor = priceMultiplierSchema.safeParse(multiplier);
  if (!factor.success) return null;
  const micros = parseMicros(factor.data);
  if (micros === null || micros <= 0n) return null;
  let scaled: PricePlan | null;
  if (plan.mode === "scheduled") {
    const defaultPrice = scalePrice(plan.defaultPrice, micros);
    const periods: Extract<PricePlan, { mode: "scheduled" }>["periods"] = [];
    if (!defaultPrice) return null;
    for (const period of plan.periods) {
      const price = scalePrice(period.price, micros);
      if (!price) return null;
      periods.push({ ...period, price });
    }
    scaled = { mode: "scheduled", defaultPrice, periods };
  } else {
    scaled = scalePrice(plan, micros);
  }
  if (!scaled) return null;
  const checked = pricePlanSchema.safeParse(scaled);
  return checked.success ? checked.data : null;
}

function priceFromSteps(steps: z.infer<typeof stepSchema>[], cacheRead = 0, cacheWrite = 0): ModelPrice | null {
  if (!steps.length) return null;
  const ordered = [...steps].sort((left, right) => left.inputMinTokens - right.inputMinTokens || left.inputMaxTokens - right.inputMaxTokens);
  if (ordered.length === 1) {
    const step = ordered[0]!;
    const value = rates(step.inputPrice, step.outputPrice, cacheRead, cacheWrite);
    return value ? { mode: "perMillionTokens", ...value } : null;
  }
  if (ordered.length > 10) return null;
  const tiers: { upTo: number | null; input: string; output: string; cacheRead: string; cacheWrite: string }[] = [];
  for (const [index, step] of ordered.entries()) {
    const value = rates(step.inputPrice, step.outputPrice, cacheRead, cacheWrite);
    if (!value) return null;
    if (index < ordered.length - 1 && (!Number.isSafeInteger(step.inputMaxTokens) || step.inputMaxTokens <= 0)) return null;
    if (index > 0 && index < ordered.length - 1 && step.inputMaxTokens <= ordered[index - 1]!.inputMaxTokens) return null;
    tiers.push({ upTo: index === ordered.length - 1 ? null : step.inputMaxTokens, ...value });
  }
  const parsed = modelPriceSchema.safeParse({ mode: "tieredTokens", tiers });
  return parsed.success ? parsed.data : null;
}

// Toonflow 规则计费（billingType 4）的规则结构：按请求参数匹配方案，方案价格可再乘计费时长。
// 这里只换算能在本站请求参数中核实的规则（分辨率/尺寸标签、时长、是否含参考视频）；
// 涉及参考素材时长合计、响应结果、额外素材加价或参数过多的规则留待管理员手动设置，避免误判价格。
const timeMultipliers = new Set(["duration", "billing_duration", "total_seconds"]);
const scalarSchema = z.union([z.string().max(128), z.number().finite(), z.boolean()]);
const sizeLabel = /^\d+(?:\.\d+)?[KkMm]$/;

function unitFromMultiplier(multiplier: string | undefined): "perSecond" | "perRequest" | null {
  if (multiplier === undefined) return "perRequest";
  return timeMultipliers.has(multiplier) ? "perSecond" : null;
}

function convertRuleCondition(condition: z.infer<typeof upstreamConditionSchema>, type: string): PriceRuleCondition[] | null {
  if (condition.aggregate !== undefined || condition.source === "response") return null;
  if (condition.field === "billing_duration") {
    // 计费时长大于 0 的自动校验条件在实际视频任务里总是成立，换算时不再保留。
    if (condition.source === "auto" && (condition.op === "gt" || condition.op === "gte") && condition.value === 0) return [];
    return null;
  }
  let field: PriceRuleCondition["field"];
  if (condition.field === "resolution") field = type === "image" ? "size" : "resolution";
  else if (condition.field === "size") field = "size";
  else if (condition.field === "duration") field = "duration";
  else if (condition.field === "reference.media_type" && type === "video") field = "reference.media_type";
  else return null;

  const values = condition.op === "in" || condition.op === "not_in"
    ? (Array.isArray(condition.value) ? condition.value : [condition.value]) : [condition.value];
  if (!values.length || values.length > 50) return null;
  const parsed: (string | number | boolean)[] = [];
  for (const item of values) {
    const result = scalarSchema.safeParse(item);
    if (!result.success) return null;
    const value = result.data;
    if (field === "size" && (typeof value !== "string" || !sizeLabel.test(value))) return null;
    if (field === "reference.media_type" && value !== "video") return null;
    if (field === "duration" && typeof value === "number" && value <= 0) return null;
    parsed.push(value);
  }
  const conditionsFor = (op: PriceRuleCondition["op"], value: string | number | boolean | (string | number | boolean)[]): PriceRuleCondition[] =>
    [{ field, op, value } as PriceRuleCondition];
  if (condition.op === "in") return parsed.length === 1 ? conditionsFor("eq", parsed[0]!) : conditionsFor("in", parsed);
  if (condition.op === "not_in") return parsed.flatMap(value => conditionsFor("neq", value));
  if (!["eq", "neq", "gt", "gte", "lt", "lte"].includes(condition.op)) return null;
  if (["gt", "gte", "lt", "lte"].includes(condition.op) && typeof parsed[0] !== "number") return null;
  if (field === "duration" && typeof parsed[0] !== "number") return null;
  return conditionsFor(condition.op as PriceRuleCondition["op"], parsed[0]!);
}

function priceFromRule(rule: unknown, type: string | undefined): ModelPrice | null {
  if (!type || type === "text") return null;
  const parsed = upstreamRuleSchema.safeParse(rule);
  if (!parsed.success) return null;
  const value = parsed.data;
  if (value.extra?.length) return null;
  if (value.multiply_divisor !== undefined && value.multiply_divisor !== 1) return null;
  if (value.plans.length > 30) return null;
  const planned: { conditions: PriceRuleCondition[]; amount: string }[] = [];
  let unit: "perSecond" | "perRequest" | null = null;
  for (const plan of value.plans) {
    const planUnit = unitFromMultiplier(plan.multiply_by ?? value.multiply_by);
    if (!planUnit || (unit && unit !== planUnit)) return null;
    unit = planUnit;
    const conditions: PriceRuleCondition[] = [];
    for (const condition of plan.conditions) {
      const converted = convertRuleCondition(condition, type);
      if (!converted) return null;
      conditions.push(...converted);
    }
    if (conditions.length > 10) return null;
    const amount = toAmount(plan.price);
    if (amount === null) return null;
    planned.push({ conditions, amount });
  }
  if (!unit) return null;
  if (type !== "video" && unit === "perSecond") return null;
  const price = modelPriceSchema.safeParse({ mode: "rule", unit, plans: planned, fallback: null });
  return price.success ? price.data : null;
}

// Toonflow 分时计费按星期几与时段区分，本站在每日时段上计价。只有覆盖全周的时段才能自动换算，其余返回 null 由管理员手动设置。
function coversWholeWeek(weekdays: number[]) {
  if (!weekdays.length) return false;
  const days = new Set(weekdays);
  return [0, 1, 2, 3, 4, 5, 6].every(day => days.has(day)) || [1, 2, 3, 4, 5, 6, 7].every(day => days.has(day));
}

export function officialToPricePlan(official: OfficialPriceLike | undefined | null, type?: string): PricePlan | null {
  if (!official) return null;
  const parsed = officialSchema.safeParse(official);
  if (!parsed.success) return null;
  const { billing } = parsed.data;
  if (billing.type === 0) {
    if (billing.tokenUnit !== undefined && billing.tokenUnit !== 1000000) return null;
    if (billing.inputPrice === undefined || billing.outputPrice === undefined) return null;
    const value = rates(billing.inputPrice, billing.outputPrice);
    return value ? { mode: "perMillionTokens", ...value } : null;
  }
  if (billing.type === 1) {
    if (billing.fixedPrice === undefined) return null;
    const amount = toAmount(billing.fixedPrice);
    return amount === null ? null : { mode: "perRequest", amount };
  }
  if (billing.type === 3) return priceFromSteps(billing.steps ?? []);
  if (billing.type === 4) return priceFromRule(billing.rule, type);
  if (billing.type === 5) {
    if (!billing.periods?.length || !billing.idleSteps?.length) return null;
    const defaultPrice = priceFromSteps(billing.idleSteps, billing.idleCacheRead, billing.idleCacheWrite);
    if (!defaultPrice) return null;
    const periods: { start: string; end: string; price: ModelPrice }[] = [];
    for (const period of billing.periods) {
      if (!coversWholeWeek(period.weekdays)) return null;
      const price = priceFromSteps(period.steps, period.cacheRead, period.cacheWrite);
      if (!price) return null;
      periods.push({ start: period.startTime, end: period.endTime, price });
    }
    const plan = pricePlanSchema.safeParse({ mode: "scheduled", defaultPrice, periods });
    return plan.success ? plan.data : null;
  }
  // 其他未知计费类型无法自动换算。
  return null;
}

export function officialPriceWithMultiplier(official: OfficialPriceLike | undefined | null, multiplier: string, type?: string) {
  const source = officialToPricePlan(official, type);
  if (!source) return null;
  const effective = scalePricePlan(source, multiplier);
  return effective ? { officialPrice: source, price: effective } : null;
}
