import axios, { type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { ElMessage } from 'element-plus';
import type { ApiPayload, ApiResult, ListParams } from '@/types';

const request: AxiosInstance = axios.create({
  baseURL: '/api',
  timeout: 60000,
});

// 请求拦截：注入 token
request.interceptors.request.use((config) => {
  const token = localStorage.getItem('vp_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// 响应拦截：统一处理错误
request.interceptors.response.use(
  (response) => {
    const res = response.data;
    // 文件流直接返回
    if (response.config.responseType === 'blob') return response;
    if (res && res.code === 0) return res;
    // silent：背景请求（如详情页照片缩略图）失败不应弹错——页面对单张照片失败有兜底
    if (!(response.config as any).silent) ElMessage.error(res?.message || '请求失败');
    return Promise.reject(new Error(res?.message || '请求失败'));
  },
  (error) => {
    const status = error.response?.status;
    const message = error.response?.data?.message || error.message || '网络错误';
    const silent = (error.config as any)?.silent === true;
    if (status === 401) {
      // 登录接口返回的 401 是「账号或密码错误」，不是会话过期：
      // 不能清 token、更不能整页跳 /login——登录页 catch 后依赖拦截器提示错误
      // （见 views/login/index.vue 的 catch 注释），整页刷新会把错误提示冲掉，
      // 还会把用户输入的密码丢掉。这里按普通错误处理（提示 + reject）即可。
      const url: string = error.config?.url || '';
      if (url.includes('/auth/login')) {
        ElMessage.error(message || '账号或密码错误');
        return Promise.reject(error);
      }
      // 其余接口的 401 才是真正的会话过期/未登录：清掉本地凭证并回登录页
      localStorage.removeItem('vp_token');
      localStorage.removeItem('vp_user');
      window.location.href = '/login';
    } else if (status === 403) {
      if (!silent) ElMessage.error(message || '无操作权限');
    } else if (!silent) {
      ElMessage.error(message);
    }
    return Promise.reject(error);
  }
);

export default request;

/** 泛型请求方法（返回已解包 data 的 ApiResult） */
export function get<T = any>(url: string, params?: ListParams): Promise<ApiResult<T>> {
  return request.get(url, { params }) as unknown as Promise<ApiResult<T>>;
}

export function post<T = any>(url: string, data?: ApiPayload, config?: AxiosRequestConfig): Promise<ApiResult<T>> {
  return request.post(url, data, config) as unknown as Promise<ApiResult<T>>;
}

export function put<T = any>(url: string, data?: ApiPayload): Promise<ApiResult<T>> {
  return request.put(url, data) as unknown as Promise<ApiResult<T>>;
}

export function del<T = any>(url: string, params?: ListParams): Promise<ApiResult<T>> {
  return request.delete(url, { params }) as unknown as Promise<ApiResult<T>>;
}
