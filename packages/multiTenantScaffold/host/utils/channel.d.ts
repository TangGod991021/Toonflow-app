import type {
  AuthenticatedOptions, RequestOptions, ProviderSources, Vendor, VendorKind,
  ModelDataParams, ModelData, PreviewData, UsageStatistics, UsageStatisticsParams, TaskRecordsPage, TaskRecordsParams,
} from "./channel/types";

export type LoginParams = { userName: string; password: string; captcha: string; originalCaptcha: string };
export type { ModelDataParams, ModelData, ModelBilling, PreviewData, UsageStatistics, UsageStatisticsParams, TaskRecord, TaskRecordsPage, TaskRecordsParams } from "./channel/types";

export function getChannel(): {
  getCaptcha(options?: RequestOptions): Promise<{ svg: string; captcha: string }>;
  login(params: LoginParams, options?: RequestOptions): Promise<{ token: string; info: { userName: string; phone: string } }>;
  getProviderSource(options: AuthenticatedOptions): Promise<ProviderSources>;
  getVendors(kind: VendorKind, options?: RequestOptions): Promise<Vendor[]>;
  getModelData(params: ModelDataParams, options: AuthenticatedOptions): Promise<ModelData[]>;
  getPreviewData(options: AuthenticatedOptions): Promise<PreviewData>;
  getUsageStatistics(params: UsageStatisticsParams, options: AuthenticatedOptions): Promise<UsageStatistics>;
  getTaskRecords(params: TaskRecordsParams, options: AuthenticatedOptions): Promise<TaskRecordsPage>;
};
