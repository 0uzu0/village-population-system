<template>
  <div class="reports-page">
    <el-tabs v-model="tab" class="report-tabs">
      <!-- ============ 成册报表 ============ -->
      <el-tab-pane label="成册报表" name="templates">
        <el-card shadow="never">
          <template #header>
            <div class="card-head">
              <span>常用名册</span>
              <span class="head-hint">模板 = 固定的筛选口径 + 固定的字段清单，避免每次导出都手工挑字段</span>
            </div>
          </template>

          <el-form :inline="true" class="filter-row">
            <el-form-item label="关键字">
              <el-input v-model="filter.keyword" placeholder="姓名 / 拼音首字母 / 身份证后四位" clearable style="width: 240px" />
            </el-form-item>
            <el-form-item label="性别">
              <el-select v-model="filter.gender" clearable placeholder="全部" style="width: 100px">
                <el-option label="男" value="MALE" />
                <el-option label="女" value="FEMALE" />
              </el-select>
            </el-form-item>
            <el-form-item label="状态">
              <el-select v-model="filter.status" clearable placeholder="全部" style="width: 120px">
                <el-option v-for="o in STATUS_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
              </el-select>
            </el-form-item>
            <el-form-item>
              <el-checkbox v-model="filter.activeOnly">只含在册人员</el-checkbox>
            </el-form-item>
          </el-form>

          <div v-loading="templateLoading" class="template-grid">
            <div v-for="t in templates" :key="t.key" class="template-card">
              <div class="t-name">{{ t.name }}</div>
              <div class="t-desc">{{ t.description }}</div>
              <div class="t-fields">
                <el-tag v-for="f in t.fields.slice(0, 6)" :key="f" size="small" type="info" class="t-field">{{ f }}</el-tag>
                <el-tag v-if="t.fields.length > 6" size="small" type="info" class="t-field">+{{ t.fields.length - 6 }}</el-tag>
              </div>
              <el-button class="t-export" type="primary" size="small" :loading="exportingKey === t.key" @click="exportTemplate(t)">
                <el-icon><Download /></el-icon>导出 Excel
              </el-button>
            </div>
            <el-empty v-if="!templateLoading && !templates.length" description="没有可用模板" />
          </div>
        </el-card>
      </el-tab-pane>

      <!-- ============ 一户一档 ============ -->
      <el-tab-pane label="一户一档" name="household">
        <el-card shadow="never" class="no-print">
          <el-form :inline="true">
            <el-form-item label="找户">
              <el-input
                v-model="familyKeyword"
                placeholder="户主姓名 / 户号 / 门牌号"
                clearable
                style="width: 260px"
                @keyup.enter="searchFamily"
                @clear="searchFamily"
              />
            </el-form-item>
            <el-form-item>
              <el-button @click="searchFamily">查询</el-button>
            </el-form-item>
            <el-form-item v-if="family">
              <el-button type="primary" @click="printSheet">
                <el-icon><Printer /></el-icon>打印 / 另存 PDF
              </el-button>
            </el-form-item>
          </el-form>

          <el-table
            v-if="familyCandidates.length"
            :data="familyCandidates"
            size="small"
            border
            highlight-current-row
            style="margin-bottom: 12px"
            @row-click="pickFamily"
          >
            <el-table-column prop="familyNo" label="户号" width="140" />
            <el-table-column prop="headName" label="户主" width="100" />
            <el-table-column prop="address" label="门牌号" min-width="200" show-overflow-tooltip />
            <el-table-column prop="village" label="所属村庄" width="140" />
            <el-table-column label="人数" width="80">
              <template #default="{ row }">{{ row.memberCount ?? '—' }}</template>
            </el-table-column>
          </el-table>
        </el-card>

        <div v-loading="familyLoading" class="sheet-wrap">
          <div v-if="family" class="print-sheet">
            <h1 class="sheet-title">一户一档</h1>
            <div class="sheet-sub">{{ family.village || '—' }} · 户号 {{ family.familyNo || '—' }} · 打印于 {{ today }}</div>

            <table class="sheet-table">
              <tbody>
                <tr>
                  <th>户主</th>
                  <td>{{ family.headName || '—' }}</td>
                  <th>家庭人数</th>
                  <td>{{ family.activeMemberCount ?? members.length }} 人</td>
                </tr>
                <tr>
                  <th>所属村庄</th>
                  <td>{{ family.village || '—' }}</td>
                  <th>所属网格</th>
                  <td>{{ family.gridName || '—' }}</td>
                </tr>
                <tr>
                  <th>门牌号</th>
                  <td colspan="3">{{ family.address || '—' }}</td>
                </tr>
              </tbody>
            </table>

            <h2 class="sheet-h2">家庭成员</h2>
            <table class="sheet-table">
              <thead>
                <tr>
                  <th style="width: 22%">姓名</th>
                  <th style="width: 12%">与户主关系</th>
                  <th style="width: 8%">性别</th>
                  <th style="width: 16%">出生日期</th>
                  <th style="width: 22%">身份证号</th>
                  <th style="width: 12%">状态</th>
                  <th style="width: 18%">联系电话</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="m in members" :key="m.memberId">
                  <td>
                    {{ m.person.name }}
                    <span v-if="m.isHouseholder" class="mark">户主</span>
                  </td>
                  <td>{{ m.relation || '—' }}</td>
                  <td>{{ genderLabel(m.person.gender) }}</td>
                  <td>{{ m.person.birthDate || '—' }}</td>
                  <td>{{ m.person.idCard || '—' }}</td>
                  <td>{{ statusLabel(m.person.status || undefined) }}</td>
                  <td>{{ m.person.phone || '—' }}</td>
                </tr>
                <tr v-if="!members.length">
                  <td colspan="7" class="empty-cell">该户暂无在册成员</td>
                </tr>
              </tbody>
            </table>

            <h2 v-if="subsidies.length" class="sheet-h2">补贴发放</h2>
            <table v-if="subsidies.length" class="sheet-table">
              <thead>
                <tr>
                  <th style="width: 22%">姓名</th>
                  <th style="width: 30%">银行账号</th>
                  <th style="width: 20%">发放金额（元/月）</th>
                  <th style="width: 28%">残疾等级</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="s in subsidies" :key="s.name">
                  <td>{{ s.name }}</td>
                  <td>{{ s.bankAccount || '—' }}</td>
                  <td>{{ s.subsidyAmount != null ? s.subsidyAmount : '—' }}</td>
                  <td>{{ s.disabilityLevel || '—' }}</td>
                </tr>
              </tbody>
            </table>

            <template v-if="photos.length">
              <h2 class="sheet-h2">现场照片</h2>
              <div class="sheet-photos">
                <div v-for="p in photos" :key="p.id" class="sheet-photo">
                  <img v-if="p.url" :src="p.url" :alt="p.alt" />
                  <div v-else class="sheet-photo-loading">加载中…</div>
                  <div class="sheet-photo-cap">{{ p.alt }}</div>
                </div>
              </div>
            </template>

            <div v-if="formerMembers.length" class="former">
              <h2 class="sheet-h2">离户成员（存档）</h2>
              <div v-for="f in formerMembers" :key="f.memberId" class="former-line">
                {{ f.person.name }}（{{ f.relation || '—' }}，{{ statusLabel(f.person.status) }}，{{ f.leaveDate || '离户日期不详' }}）
              </div>
            </div>

            <div class="sheet-foot">本表由村人口管理系统生成，数据以系统记录为准。</div>
          </div>

          <el-empty v-else-if="!familyLoading" description="先按户主姓名或门牌号找到一户，再生成 A4 档案" />
        </div>
      </el-tab-pane>

      <!-- ============ 月度快照 ============ -->
      <el-tab-pane label="月度快照" name="monthly">
        <el-card shadow="never">
          <template #header>
            <div class="card-head">
              <span>月度报表</span>
              <div class="head-right">
                <el-date-picker
                  v-model="month"
                  type="month"
                  value-format="YYYY-MM"
                  placeholder="选择月份"
                  style="width: 140px"
                />
                <el-button size="small" @click="loadMonthly">查询</el-button>
                <el-button size="small" type="primary" :loading="savingSnapshot" @click="saveSnapshot">
                  <el-icon><Files /></el-icon>保存为本月快照
                </el-button>
              </div>
            </div>
          </template>

          <div v-loading="monthlyLoading">
            <div class="month-hint">
              {{ month }} 的数据来源：
              <el-tag v-if="snapshotAt" size="small" type="success">已固化快照（{{ snapshotAt }}）</el-tag>
              <el-tag v-else size="small" type="warning">实时计算（未固化，历史查询建议先保存快照）</el-tag>
            </div>

            <div class="metric-grid">
              <div v-for="m in metrics" :key="m.key" class="metric-card">
                <div class="m-name">{{ m.name }}</div>
                <div class="m-value">{{ m.value }}</div>
              </div>
            </div>
            <el-empty v-if="!monthlyLoading && !metrics.length" description="该月暂无数据" />
          </div>
        </el-card>

        <el-card shadow="never" class="history-card">
          <template #header>
            <div class="card-head">
              <span>近 12 个月</span>
              <el-button size="small" @click="loadHistory">刷新</el-button>
            </div>
          </template>
          <el-table :data="history" v-loading="historyLoading" size="small" border>
            <el-table-column prop="month" label="月份" width="110" />
            <el-table-column label="在册总人口" width="120">
              <template #default="{ row }">{{ row.metrics?.TOTAL_POP ?? '—' }}</template>
            </el-table-column>
            <el-table-column label="户数" width="100">
              <template #default="{ row }">{{ row.metrics?.HOUSEHOLD ?? '—' }}</template>
            </el-table-column>
            <el-table-column label="出生" width="90">
              <template #default="{ row }">{{ row.metrics?.BIRTH ?? '—' }}</template>
            </el-table-column>
            <el-table-column label="死亡" width="90">
              <template #default="{ row }">{{ row.metrics?.DEATH ?? '—' }}</template>
            </el-table-column>
            <el-table-column label="迁入" width="90">
              <template #default="{ row }">{{ row.metrics?.MOVE_IN ?? '—' }}</template>
            </el-table-column>
            <el-table-column label="迁出" width="90">
              <template #default="{ row }">{{ row.metrics?.MOVE_OUT ?? '—' }}</template>
            </el-table-column>
            <el-table-column label="重点人群" width="110">
              <template #default="{ row }">{{ row.metrics?.KEY_GROUPS ?? '—' }}</template>
            </el-table-column>
            <el-table-column prop="snapshotAt" label="快照时间" min-width="160" />
          </el-table>
        </el-card>
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import request from '@/api/request';
import { familyApi, fileApi, personApi, reportApi } from '@/api';
import { formatTime, genderLabel } from '@/utils/format';
import { STATUS_OPTIONS, statusLabel } from '@/utils/personStatus';

interface ReportTemplate {
  key: string;
  name: string;
  description: string;
  fields: string[];
}

interface Metric {
  key: string;
  name: string;
  value: number;
}

interface FamilyMember {
  memberId: number;
  relation?: string | null;
  isHouseholder: boolean;
  joinDate?: string | null;
  person: {
    id: number;
    name: string;
    gender?: string | null;
    birthDate?: string | null;
    personNo?: string | null;
    idCard?: string | null;
    phone?: string | null;
    phoneBackup?: string | null;
    status?: string | null;
  };
}

interface SubsidyRow {
  name: string;
  bankAccount?: string | null;
  subsidyAmount?: number | null;
  disabilityLevel?: string | null;
}

interface PhotoItem {
  id: number;
  alt: string;
  url?: string;
}

const tab = ref('templates');

/* ---------- 成册报表 ---------- */
const templates = ref<ReportTemplate[]>([]);
const templateLoading = ref(false);
const exportingKey = ref('');
const filter = reactive({
  keyword: '',
  gender: '' as string,
  status: '' as string,
  activeOnly: true,
});

async function loadTemplates(): Promise<void> {
  templateLoading.value = true;
  try {
    const res = await reportApi.templates();
    templates.value = (res.data?.list || []) as ReportTemplate[];
  } finally {
    templateLoading.value = false;
  }
}

/** 把筛选条件里没填的项剔掉：后端把空串当「筛空值」处理会查不到人 */
function buildExportBody(templateKey: string): Record<string, unknown> {
  const body: Record<string, unknown> = { template: templateKey, activeOnly: filter.activeOnly };
  if (filter.keyword.trim()) body.keyword = filter.keyword.trim();
  if (filter.gender) body.gender = filter.gender;
  if (filter.status) body.status = filter.status;
  return body;
}

async function exportTemplate(t: ReportTemplate): Promise<void> {
  exportingKey.value = t.key;
  try {
    const resp: any = await reportApi.export(buildExportBody(t.key));
    const blob = resp.data as Blob;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${t.name}-${today.value.replace(/-/g, '')}.xlsx`;
    a.click();
    // 延迟回收：部分浏览器在 click() 后立刻 revoke 会拿到空文件
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    ElMessage.success(`已导出「${t.name}」`);
  } finally {
    exportingKey.value = '';
  }
}

/* ---------- 一户一档 ---------- */
const familyKeyword = ref('');
const familyCandidates = ref<any[]>([]);
const family = ref<any>(null);
const familyLoading = ref(false);
const members = computed<FamilyMember[]>(() => (family.value?.members || []) as FamilyMember[]);
const formerMembers = computed<any[]>(() => (family.value?.formerMembers || []) as any[]);
const subsidies = ref<SubsidyRow[]>([]);
const photos = ref<PhotoItem[]>([]);

async function searchFamily(): Promise<void> {
  const kw = familyKeyword.value.trim();
  if (!kw) {
    familyCandidates.value = [];
    return;
  }
  const res = await familyApi.list({ keyword: kw, page: 1, pageSize: 20 });
  familyCandidates.value = (res.data?.list || []) as any[];
  if (!familyCandidates.value.length) ElMessage.info('没有找到匹配的家庭');
}

async function pickFamily(row: any): Promise<void> {
  await loadFamily(row.id);
}

function revokePhotos(): void {
  photos.value.forEach((p) => {
    if (p.url) URL.revokeObjectURL(p.url);
  });
  photos.value = [];
}

/**
 * 每户最多取 8 张照片、并发 3 张。
 * 打印稿上照片只是「留痕佐证」，不是主体；取太多会把村委那台小服务器拖垮。
 */
async function loadHouseholdPhotos(list: FamilyMember[]): Promise<void> {
  const MAX_PHOTOS = 8;
  const queue: { id: number; alt: string }[] = [];
  for (const m of list) {
    try {
      const res: any = await fileApi.listByBiz('PERSON', m.person.id);
      const files: any[] = res.data?.list || [];
      for (const f of files) {
        if (queue.length >= MAX_PHOTOS) break;
        queue.push({ id: f.id, alt: `${m.person.name} · ${f.fileName || '现场照片'}` });
      }
    } catch {
      // 单人附件取不到不影响整户档案
    }
    if (queue.length >= MAX_PHOTOS) break;
  }

  photos.value = queue.map((q) => ({ id: q.id, alt: q.alt }));
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      const item = queue[cursor];
      cursor += 1;
      try {
        const resp: any = await request.get(`/files/${item.id}/thumb`, { responseType: 'blob' });
        const target = photos.value.find((p) => p.id === item.id);
        if (target) target.url = URL.createObjectURL(resp.data as Blob);
      } catch {
        // 单张失败就留占位，不打断打印稿生成
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
}

async function loadFamily(id: number): Promise<void> {
  familyLoading.value = true;
  revokePhotos();
  subsidies.value = [];
  try {
    const res = await familyApi.detail(id);
    family.value = res.data;
    const list = (res.data?.members || []) as FamilyMember[];
    // 补贴与残疾信息在人员详情里，逐个补一次；失败的人只是少一行，不影响整户
    const rows = await Promise.all(
      list.map(async (m) => {
        try {
          const d = await personApi.detail(m.person.id);
          const p: any = d.data || {};
          return {
            name: m.person.name,
            bankAccount: p.bankAccount ?? null,
            subsidyAmount: p.subsidyAmount ?? null,
            disabilityLevel: p.disabilityLevel ?? null,
          } as SubsidyRow;
        } catch {
          return { name: m.person.name, bankAccount: null, subsidyAmount: null, disabilityLevel: null } as SubsidyRow;
        }
      })
    );
    // 只保留真正有补贴或残疾信息的行，避免整张表全是「—」
    subsidies.value = rows.filter((r) => r.bankAccount || r.subsidyAmount != null || r.disabilityLevel);
    void loadHouseholdPhotos(list);
  } finally {
    familyLoading.value = false;
  }
}

function printSheet(): void {
  window.print();
}

/* ---------- 月度快照 ---------- */
const month = ref('');
const metrics = ref<Metric[]>([]);
const snapshotAt = ref('');
const monthlyLoading = ref(false);
const savingSnapshot = ref(false);
const history = ref<any[]>([]);
const historyLoading = ref(false);

function monthOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function loadMonthly(): Promise<void> {
  monthlyLoading.value = true;
  try {
    const res = await reportApi.monthly(month.value || undefined);
    const data: any = res.data || {};
    month.value = data.month || month.value;
    metrics.value = (data.metrics || []) as Metric[];
    snapshotAt.value = data.snapshotAt ? formatTime(data.snapshotAt) : '';
  } finally {
    monthlyLoading.value = false;
  }
}

async function saveSnapshot(): Promise<void> {
  savingSnapshot.value = true;
  try {
    const res = await reportApi.monthlySnapshot({ month: month.value });
    const data: any = res.data || {};
    // 后端用 ON DUPLICATE KEY UPDATE 重算覆盖，重复保存是安全的重算，不是冲突
    ElMessage.success(`${data.month || month.value} 快照已保存（${data.saved ?? 0} 项指标）`);
    await Promise.all([loadMonthly(), loadHistory()]);
  } finally {
    savingSnapshot.value = false;
  }
}

async function loadHistory(): Promise<void> {
  historyLoading.value = true;
  try {
    const res = await reportApi.monthlyList(12);
    history.value = (res.data?.list || []) as any[];
  } finally {
    historyLoading.value = false;
  }
}

/* ---------- 通用 ---------- */
const today = computed(() => new Date().toLocaleDateString('zh-CN'));

watch(tab, (v) => {
  if (v === 'templates' && !templates.value.length) void loadTemplates();
  if (v === 'monthly' && !metrics.value.length) void Promise.all([loadMonthly(), loadHistory()]);
});

onMounted(() => {
  month.value = monthOf(new Date());
  void loadTemplates();
});

onBeforeUnmount(() => {
  revokePhotos();
});
</script>

<style>
/* 打印规则必须是全局的：scoped 样式会给选择器加上 data-v 属性，body 上的规则不会命中 */
@media print {
  body * {
    visibility: hidden;
  }
  .print-sheet,
  .print-sheet * {
    visibility: visible;
  }
  .print-sheet {
    position: absolute;
    left: 0;
    top: 0;
    width: 100%;
    margin: 0;
    padding: 0;
    box-shadow: none;
    border: none;
  }
  .no-print {
    display: none !important;
  }
}
</style>

<style scoped>
.reports-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.head-hint {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.head-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.filter-row {
  margin-bottom: 4px;
}
.template-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 12px;
}
.template-card {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.t-name {
  font-size: 15px;
  font-weight: 600;
}
.t-desc {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.6;
  min-height: 38px;
}
.t-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.t-field {
  max-width: 100%;
}
.t-export {
  margin-top: auto;
}
.sheet-wrap {
  display: flex;
  justify-content: center;
}
.print-sheet {
  width: 210mm;
  min-height: 297mm;
  padding: 15mm;
  background: #fff;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.08);
  box-sizing: border-box;
  color: #222;
}
.sheet-title {
  text-align: center;
  font-size: 22px;
  letter-spacing: 6px;
  margin: 0 0 6px;
}
.sheet-sub {
  text-align: center;
  font-size: 12px;
  color: #666;
  margin-bottom: 14px;
}
.sheet-h2 {
  font-size: 14px;
  margin: 16px 0 6px;
  padding-left: 8px;
  border-left: 3px solid #409eff;
}
.sheet-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.sheet-table th,
.sheet-table td {
  border: 1px solid #999;
  padding: 5px 7px;
  text-align: left;
  word-break: break-all;
}
.sheet-table th {
  background: #f5f5f5;
  font-weight: 600;
}
.empty-cell {
  text-align: center;
  color: #999;
}
.mark {
  font-size: 10px;
  color: #fff;
  background: #409eff;
  border-radius: 2px;
  padding: 0 3px;
  margin-left: 4px;
}
.sheet-photos {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
}
.sheet-photo img,
.sheet-photo-loading {
  width: 100%;
  height: 90px;
  object-fit: cover;
  border: 1px solid #ddd;
  border-radius: 3px;
}
.sheet-photo-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: #aaa;
  background: #fafafa;
}
.sheet-photo-cap {
  font-size: 10px;
  color: #666;
  margin-top: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.former {
  margin-top: 8px;
}
.former-line {
  font-size: 12px;
  color: #666;
  line-height: 1.8;
}
.sheet-foot {
  margin-top: 18px;
  font-size: 11px;
  color: #999;
  text-align: center;
}
.month-hint {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  margin-bottom: 10px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.metric-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
}
.metric-card {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  padding: 10px 12px;
}
.m-name {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.m-value {
  font-size: 24px;
  font-weight: 600;
  line-height: 1.4;
}
.history-card {
  margin-top: 12px;
}
</style>
