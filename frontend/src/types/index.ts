// 通用响应结构。默认保持 any 以兼容现有页面的灵活解包；新接口应声明具体 T。
export interface ApiResult<T = any> {
  code: number;
  message: string;
  data: T;
}

export interface PageResult<T = any> {
  list: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** 列表查询的通用参数：页码/每页 + 可选筛选字段。 */
export type ListParams = Record<string, string | number | boolean | null | undefined>;

/** API 请求载荷：按 JSON 对象传入，具体字段由调用方校验。 */
export type ApiPayload = Record<string, unknown> | FormData;

// 登录用户
export interface UserInfo {
  id: number;
  username: string;
  realName: string;
  isAdmin: boolean;
  roles: string[];
  permissions: string[];
}

export interface TagItem {
  id: number;
  name: string;
  code: string;
  color: string;
}

export interface PersonItem {
  id: number;
  personNo: string;
  name: string;
  formerName?: string;
  gender: string;
  birthDate?: string;
  age?: number;
  idCard?: string;
  phone?: string;
  hukouAddress?: string;
  liveAddress?: string;
  village?: string;
  gridId?: number;
  gridName?: string;
  familyId?: number;
  familyName?: string;
  relation?: string;
  status: string;
  /** 状态生效日期：死亡日期 / 迁出日期 */
  statusDate?: string | null;
  remark?: string;
  dataSource?: string;
  updatedAt?: string;
  tags: TagItem[];
}


/* ---------- 变更历史（person/detail.vue → components/ChangeTimeline.vue） ---------- */

export interface PersonChangeRow {
  id?: number;
  change_type: string;
  field_name: string;
  old_value?: unknown;
  new_value?: unknown;
  reason?: string | null;
  created_at?: string;
}

/* ---------- 数据质量 ---------- */

/** 9 类问题的固定键（后端顺序即展示顺序） */
export type QualityIssueKey =
  | 'NO_ID_CARD'
  | 'NO_PHONE'
  | 'NO_GRID'
  | 'NO_FAMILY'
  | 'ADDR_DUP'
  | 'AGE_ABNORMAL'
  | 'STATUS_TAG_CONFLICT'
  | 'HOUSEHOLDER_MISMATCH'
  | 'RELATION_MISSING';

export interface QualitySummaryRow {
  key: QualityIssueKey | string;
  label: string;
  severity: string;
  count: number;
}

export interface QualityPersonRow {
  id: number;
  personNo?: string;
  name: string;
  gender?: string;
  birthDate?: string | null;
  idCard?: string | null;
  phone?: string | null;
  status: string;
  village?: string | null;
  gridName?: string | null;
  familyId?: number | null;
  updatedAt?: string;
}

export interface DuplicateCandidate {
  id: number;
  name: string;
  gender?: string;
  birthDate?: string | null;
  idCardMasked?: string;
  phoneMasked?: string;
  village?: string | null;
  familyId?: number | null;
  reason: string;
}

export type BatchAction = 'DELETE' | 'DISABLE_TAGS' | 'SET_STATUS';

export interface BatchPreviewResult {
  action: BatchAction | string;
  total: number;
  found: number;
  breakdown: { key: string; label: string; count: number }[];
  samples: { id: number; name: string; village?: string | null }[];
  warnings: string[];
}

/* ---------- 报表中心 ---------- */

export interface ReportTemplate {
  key: string;
  name: string;
  description?: string;
  fields?: string[];
}

export interface ReportMetric {
  key: string;
  name: string;
  value: number;
}

export interface MonthlyReport {
  month: string;
  snapshotAt: string | null;
  metrics: ReportMetric[];
}

export interface MonthlyHistoryRow {
  month: string;
  snapshotAt: string | null;
  metrics: Record<string, number>;
}

/* ---------- 状态联动规则 ---------- */

export interface StatusLinkRule {
  id: number;
  fromStatus?: string | null;
  toStatus: string;
  tagId: number;
  tagName?: string | null;
  action: 'ENABLE' | 'DISABLE';
  remark?: string | null;
  enabled: number;
  createdAt?: string;
  updatedAt?: string;
}