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
