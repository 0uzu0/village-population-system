import request, { get, post, put, del } from './request';
import type { ApiPayload, ListParams, PageResult, UserInfo } from '@/types';

// ===== 认证 =====
export const authApi = {
  login: (data: { username: string; password: string }) => post<{ token: string; user: UserInfo }>('/auth/login', data),
  me: () => get<UserInfo>('/auth/me'),
  changePassword: (data: { oldPassword: string; newPassword: string }) => put('/auth/password', data),
};

// ===== 人员 =====
export const personApi = {
  list: (params: ListParams) => get<PageResult>('/persons', params),
  detail: (id: number) => get(`/persons/${id}`),
  create: (data: ApiPayload) => post('/persons', data),
  update: (id: number, data: ApiPayload) => put(`/persons/${id}`, data),
  changeStatus: (id: number, data: ApiPayload) => post(`/persons/${id}/status`, data),
  batchStatus: (data: ApiPayload) => post('/persons/batch-status', data),
  undoBatchStatus: (token: string) => post('/persons/batch-status/undo', { token }),
  changes: (id: number) => get(`/persons/${id}/changes`),
  addTag: (id: number, data: ApiPayload) => post(`/persons/${id}/tags`, data),
  removeTag: (id: number, linkId: number) => del(`/persons/${id}/tags/${linkId}`),
  batchTags: (data: ApiPayload) => post('/persons/batch-tags', data),
  remove: (id: number) => del(`/persons/${id}`),
  options: () => get('/persons/meta/options'),
};

// ===== 家庭 =====
export const familyApi = {
  list: (params: ListParams) => get<PageResult>('/families', params),
  detail: (id: number) => get(`/families/${id}`),
  create: (data: ApiPayload) => post('/families', data),
  update: (id: number, data: ApiPayload) => put(`/families/${id}`, data),
  addMember: (id: number, data: ApiPayload) => post(`/families/${id}/members`, data),
  removeMember: (id: number, memberId: number) => del(`/families/${id}/members/${memberId}`),
  changeHead: (id: number, data: ApiPayload) => post(`/families/${id}/head`, data),
  remove: (id: number) => del(`/families/${id}`),
  /** 按门牌号（地址）自动归户；dryRun=1 仅预览 */
  autoGroup: (data: ApiPayload) => post('/families/auto-group', data),
};

// ===== 网格 =====
export const gridApi = {
  list: (params: ListParams) => get<PageResult>('/grids', params),
  villages: (params?: ListParams) => get('/grids/villages', params),
  /** 保存村庄负责人/手机号（落库，需 grid:manage） */
  saveVillageContact: (data: { villageName: string; manager?: string; phone?: string }) =>
    put('/grids/villages/contact', data),
  detail: (id: number) => get(`/grids/${id}`),
  create: (data: ApiPayload) => post('/grids', data),
  update: (id: number, data: ApiPayload) => put(`/grids/${id}`, data),
  transferPerson: (data: ApiPayload) => post('/grids/transfer-person', data),
  remove: (id: number) => del(`/grids/${id}`),
};

// ===== 标签 =====
export const tagApi = {
  categories: () => get('/tags/categories'),
  createCategory: (data: ApiPayload) => post('/tags/categories', data),
  updateCategory: (id: number, data: ApiPayload) => put(`/tags/categories/${id}`, data),
  definitions: (params: ListParams) => get<PageResult>('/tags/definitions', params),
  createDefinition: (data: ApiPayload) => post('/tags/definitions', data),
  updateDefinition: (id: number, data: ApiPayload) => put(`/tags/definitions/${id}`, data),
  toggleDefinition: (id: number) => post(`/tags/definitions/${id}/toggle`),
  removeDefinition: (id: number) => del(`/tags/definitions/${id}`),
  history: (params: ListParams) => get<PageResult>('/tags/history', params),
};

// ===== 重点人群 =====
export const keyGroupApi = {
  quick: () => get('/key-groups/quick'),
  query: (params: ListParams) => get('/key-groups/query', params),
};

// ===== 统计 =====
export const statisticsApi = {
  dashboard: () => get('/statistics/dashboard'),
  distributions: () => get('/statistics/distributions'),
  changes: () => get('/statistics/changes'),
  imports: () => get('/statistics/imports'),
};

// ===== Excel =====
export const excelApi = {
  template: () => request.get('/excel/template', { responseType: 'blob' }),
  import: (formData: FormData) => post('/excel/import', formData),
  keyGroupTypes: () => get<Array<{ type: string; label: string }>>('/excel/key-group/types'),
  /** 旧版 5 列重点人群名单模板（v2.9.1 起页面不再使用，保留 API 兼容旧脚本） */
  keyGroupTemplate: () => request.get('/excel/template/key-group', { responseType: 'blob' }),
  importKeyGroup: (formData: FormData) => post('/excel/import-key-group', formData),
  specialTypes: () => get<Array<{ type: string; label: string }>>('/excel/special/types'),
  specialTemplate: (type: string) => request.get(`/excel/template/special/${type}`, { responseType: 'blob' }),
  importSpecial: (formData: FormData) => post('/excel/import-special', formData),
  importTasks: (params: ListParams) => get<PageResult>('/excel/import-tasks', params),
  importErrors: (id: number) => get(`/excel/import-tasks/${id}/errors`),
  /**
   * 名单更新与打标签（合并原「重点人群导入」与「更新导入」）：
   * 按身份证号匹配已有档案，更新白名单里的手机号/地址/村庄/网格，并按「人员类别」打重点人群标签。
   *
   * 为什么拆成 preview + apply 两步：`/excel/import` 是「新增」，身份证已存在就整行失败，
   * 而现场拿回来的是重新核对过的名单——几千行不可能手改。但「批量覆盖」是危险动作，
   * 所以先把差异算出来给用户看（preview 不写库，可以反复上传），
   * 看清「改谁、改哪一格、打什么标签」之后再 apply 落库，并留下可撤销的变更记录。
   */
  previewImportUpdate: (formData: FormData) => post('/excel/import-update/preview', formData),
  /** 执行更新：fields 必须是白名单里的键；applyTags 控制是否执行本批标签；reason 记进变更记录 */
  applyImportUpdate: (data: ApiPayload) => post('/excel/import-update/apply', data),
  /** 撤销某次更新/标签（30 天窗口内；期间被手工改过的格子与标签后端会跳过不动） */
  undoImportUpdate: (id: number) => post(`/excel/import-update/${id}/undo`),
  importUpdateBatches: (params: ListParams) => get<PageResult>('/excel/import-update/batches', params),
  /** 合并导入模板（身份/联系字段 + 人员类别/依据/生效日期，13 列；旧 5/9/14 列模板仍可读） */
  updateTemplate: () => request.get('/excel/template/update', { responseType: 'blob' }),
  /** 把某次预检的结果导成 Excel：原表 + 「行号/判定/原因」附注，改完可整份重新上传 */
  exportImportUpdate: (id: number) =>
    request.get(`/excel/import-update/batches/${id}/export`, { responseType: 'blob' }),
  export: (data: ApiPayload) => post('/excel/export', data),
  /**
   * 导出可选字段。
   * 必须从后端取：这份清单原先在前端硬编码过一份，已经与后端漂移
   * （少了所属村庄、重点人群标志列与全部标签），用户勾不到这些列。
   */
  exportFields: () => get<{ key: string; label: string }[]>('/excel/export-fields'),
  exportTasks: () => get('/excel/export-tasks'),
  downloadExport: (id: number) => request.get(`/excel/export-tasks/${id}/download`, { responseType: 'blob' }),
  downloadErrors: (id: number) => request.get(`/excel/import-tasks/${id}/errors/download`, { responseType: 'blob' }),
};

// ===== 导入待核查人员 =====
export const pendingApi = {
  list: (params: ListParams) => get<PageResult>('/pending', params),
  summary: () => get('/pending/summary'),
  detail: (id: number) => get(`/pending/${id}`),
  update: (id: number, data: ApiPayload) => put(`/pending/${id}`, data),
  confirm: (id: number, data?: ApiPayload) => post(`/pending/${id}/confirm`, data || {}),
  ignore: (id: number, data?: ApiPayload) => post(`/pending/${id}/ignore`, data || {}),
  remove: (id: number) => del(`/pending/${id}`),
  batchDelete: (ids: number[]) => post('/pending/batch-delete', { ids }),
  batchIgnore: (ids: number[]) => post('/pending/batch-ignore', { ids }),
};

// ===== 用户与权限 =====
export const userApi = {
  list: (params: ListParams) => get<PageResult>('/users', params),
  create: (data: ApiPayload) => post('/users', data),
  update: (id: number, data: ApiPayload) => put(`/users/${id}`, data),
  toggle: (id: number) => post(`/users/${id}/toggle`),
  roles: () => get('/users/roles'),
  permissions: () => get('/users/permissions'),
};

// ===== 审计 =====
export const auditApi = {
  list: (params: ListParams) => get<PageResult>('/audit-logs', params),
  dicts: (type: string) => get(`/audit-logs/dicts/${type}`),
  /** 导出 CSV 归档；responseType 必须是 blob，否则拦截器会把二进制当 JSON 解析 */
  exportCsv: (params: ListParams) => request.get('/audit-logs/export', { params, responseType: 'blob' }),
};

// ===== AI 接入（MCP）=====
/**
 * 长期令牌与能力清单。
 * 令牌的明文只在 create 的响应里出现一次，之后任何接口都拿不回来——
 * 所以页面必须在创建成功的那一次就把值交给用户复制。
 */
export const mcpApi = {
  /** 我有哪些令牌（管理员加 all=1 看全员） */
  tokens: (all = false) => get('/mcp/tokens', all ? { all: 1 } : undefined),
  createToken: (data: { name: string; scope: 'read' | 'write'; expiresInDays?: number }) =>
    post<{ id: number; token: string; name: string; scope: string; expiresAt: string | null }>('/mcp/tokens', data),
  revokeToken: (id: number) => del(`/mcp/tokens/${id}`),
  revokeAll: () => post('/mcp/tokens/revoke-all'),
  /** 能力清单：当前账号能用多少工具、写入开没开 */
  manifest: () => get('/mcp/manifest'),
};

// ===== 专项条口台账 =====
export const ledgerApi = {
  meta: () => get('/ledgers/meta'),
  list: (params: ListParams) => get<PageResult>('/ledgers/records', params),
  detail: (id: number) => get(`/ledgers/records/${id}`),
  create: (data: ApiPayload) => post('/ledgers/records', data),
  update: (id: number, data: ApiPayload) => put(`/ledgers/records/${id}`, data),
  remove: (id: number) => del(`/ledgers/records/${id}`),
  stats: (params: ListParams) => get('/ledgers/stats', params),
};

// ===== 通用附件 =====
export const fileApi = {
  upload: (formData: FormData) => post('/files/upload', formData),
  /**
   * 按归属对象查附件（`bizType=PERSON&bizId=12`）。
   * 人员详情的「现场照片」区靠它把移动端上传的留痕照片读回来——
   * 照片是按 bizType/bizId 挂到人身上的，不按人查就只能翻整个附件表。
   */
  listByBiz: (bizType: 'PERSON' | 'LEDGER', bizId: number, pageSize = 100) =>
    get<PageResult>('/files', { bizType, bizId, pageSize }),
  remove: (id: number) => del(`/files/${id}`),
};

// ===== 数据质量 =====
/**
 * 数据质量看板。
 *
 * 为什么放在后端算：九类问题（缺身份证/缺手机/未挂网格/未挂家庭/缺出生日期/
 * 年龄异常/状态与标签矛盾/地址重复/无标签）的判定口径必须与人口列表、重点人群、
 * 导出完全一致——口径写在前端就会出现「看板说 12 人缺身份证，点进去只有 9 人」。
 * 后端把条件抽成一个 `issueCondition()`，看板计数与待修列表共用同一份 SQL。
 */
export const qualityApi = {
  summary: () => get('/quality/summary'),
  list: (params: ListParams) => get<PageResult>('/quality/list', params),
  /** 保存前的疑似重复提醒：传姓名/出生日期/家庭/身份证任意组合 */
  duplicates: (data: ApiPayload) => post('/quality/duplicates', data),
  /** 批量操作前的「影响预览」，返回将影响多少人、其中谁有补贴/附件/户主身份 */
  batchPreview: (data: ApiPayload) => post('/quality/batch-preview', data),
};

// ===== 月度快照（系统设置 → 月度快照；原报表中心已下线） =====
export const reportApi = {
  monthly: (month?: string) => get('/reports/monthly', month ? { month } : undefined),
  monthlyList: (limit = 12) => get('/reports/monthly/list', { limit }),
  monthlySnapshot: (data: ApiPayload) => post('/reports/monthly/snapshot', data),
};

// ===== 状态联动规则 =====
export const statusRuleApi = {
  list: () => get('/status-rules'),
  create: (data: ApiPayload) => post('/status-rules', data),
  update: (id: number, data: ApiPayload) => put(`/status-rules/${id}`, data),
  remove: (id: number) => del(`/status-rules/${id}`),
  /** 把代码里硬编码的两条默认规则写进表（升级后首次使用） */
  seed: () => post('/status-rules/seed'),
};
