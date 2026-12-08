<template>
  <div class="quality-page">
    <el-card shadow="never">
      <template #header>
        <div class="card-head">
          <span>数据质量看板</span>
          <el-button size="small" :loading="summaryLoading" @click="loadAll">
            <el-icon><Refresh /></el-icon>刷新
          </el-button>
        </div>
      </template>

      <div v-loading="summaryLoading" class="issue-grid">
        <div
          v-for="it in issues"
          :key="it.key"
          class="issue-card"
          :class="[`sev-${(it.severity || 'LOW').toLowerCase()}`, { active: activeIssue === it.key }]"
          @click="selectIssue(it.key)"
        >
          <div class="issue-label">{{ it.label }}</div>
          <div class="issue-count">{{ it.count }}</div>
          <div class="issue-foot">
            <span class="sev-tag">{{ severityText(it.severity) }}</span>
            <span v-if="it.count > 0" class="go">查看名单 →</span>
            <span v-else class="ok">已达标</span>
          </div>
        </div>
      </div>
      <div class="hint">
        数字为「有问题的人数」。点卡片看名单；再点一次取消筛选。手机号、身份证号在这里只显示掩码，修改要到人员档案里做。
      </div>
    </el-card>

    <el-card shadow="never" class="list-card">
      <template #header>
        <div class="card-head">
          <span>
            待修名单
            <el-tag v-if="activeIssue" size="small" closable class="cur-issue" @close="selectIssue('')">
              {{ activeIssueLabel }}
            </el-tag>
            <span v-else class="cur-all">（未选择类别，显示全部在册人员）</span>
          </span>
          <div class="head-right">
            <el-input
              v-model="keyword"
              placeholder="姓名 / 拼音首字母 / 身份证后四位"
              clearable
              style="width: 260px"
              @keyup.enter="doSearch"
              @clear="doSearch"
            />
            <el-button size="small" @click="doSearch">查询</el-button>
          </div>
        </div>
      </template>

      <el-table :data="list" v-loading="loading" border stripe size="small" row-key="id">
        <el-table-column prop="name" label="姓名" width="100" />
        <el-table-column label="性别" width="70">
          <template #default="{ row }">{{ genderLabel(row.gender) }}</template>
        </el-table-column>
        <el-table-column prop="birthDate" label="出生日期" width="110" />
        <el-table-column label="身份证号" width="170">
          <template #default="{ row }">{{ row.idCardMasked || row.idCard || '—' }}</template>
        </el-table-column>
        <el-table-column label="手机号" width="130">
          <template #default="{ row }">{{ row.phone || row.phoneMasked || '—' }}</template>
        </el-table-column>
        <el-table-column label="状态" width="90">
          <template #default="{ row }">
            <el-tag :type="statusTagType(row.status)" size="small">{{ statusLabel(row.status) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="village" label="所属村庄" min-width="120" show-overflow-tooltip />
        <el-table-column prop="gridName" label="所属网格" min-width="110" show-overflow-tooltip />
        <el-table-column label="更新时间" width="150">
          <template #default="{ row }">{{ formatTime(row.updatedAt) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="100" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click="openPerson(row.id)">查看档案</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <el-empty :description="activeIssue ? '这一类没有问题，很好' : '没有匹配的人员'" />
        </template>
      </el-table>

      <el-pagination
        class="pagination"
        background
        layout="total, sizes, prev, pager, next, jumper"
        :total="total"
        :current-page="page"
        :page-size="pageSize"
        :page-sizes="[20, 50, 100]"
        @current-change="onPageChange"
        @size-change="onSizeChange"
      />
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { qualityApi } from '@/api';
import { formatTime, genderLabel } from '@/utils/format';
import { statusLabel, statusTagType } from '@/utils/personStatus';

/** 一类数据问题：key 与后端 issueCondition() 的枚举一一对应 */
interface IssueStat {
  key: string;
  label: string;
  severity: string;
  count: number;
}

interface QualityPerson {
  id: number;
  name: string;
  gender?: string | null;
  birthDate?: string | null;
  idCard?: string | null;
  idCardMasked?: string | null;
  phone?: string | null;
  phoneMasked?: string | null;
  status?: string | null;
  village?: string | null;
  gridName?: string | null;
  updatedAt?: string | null;
}

const router = useRouter();

const issues = ref<IssueStat[]>([]);
const summaryLoading = ref(false);
const loading = ref(false);
const list = ref<QualityPerson[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref(20);
const activeIssue = ref('');
const keyword = ref('');

const activeIssueLabel = computed(
  () => issues.value.find((it) => it.key === activeIssue.value)?.label ?? ''
);

/** 严重度文案：后端只给 HIGH/MEDIUM/LOW，界面要能一眼看出先修哪个 */
function severityText(severity?: string): string {
  const s = (severity || 'LOW').toUpperCase();
  if (s === 'HIGH') return '优先处理';
  if (s === 'MEDIUM') return '建议处理';
  return '可择期处理';
}

async function loadSummary(): Promise<void> {
  summaryLoading.value = true;
  try {
    const res = await qualityApi.summary();
    issues.value = (res.data?.list || []) as IssueStat[];
  } finally {
    summaryLoading.value = false;
  }
}

async function loadList(): Promise<void> {
  loading.value = true;
  try {
    const res = await qualityApi.list({
      issue: activeIssue.value || undefined,
      keyword: keyword.value.trim() || undefined,
      page: page.value,
      pageSize: pageSize.value,
    });
    list.value = (res.data?.list || []) as QualityPerson[];
    total.value = Number(res.data?.total || 0);
  } finally {
    loading.value = false;
  }
}

function selectIssue(key: string): void {
  // 再点一次同一个卡片 = 取消筛选，避免用户只能靠刷新页面回到全量
  activeIssue.value = activeIssue.value === key ? '' : key;
  page.value = 1;
  void loadList();
}

function doSearch(): void {
  page.value = 1;
  void loadList();
}

function onPageChange(p: number): void {
  page.value = p;
  void loadList();
}

function onSizeChange(s: number): void {
  pageSize.value = s;
  page.value = 1;
  void loadList();
}

function openPerson(id: number): void {
  router.push(`/persons/${id}`);
}

function loadAll(): void {
  void loadSummary();
  void loadList();
}

onMounted(loadAll);
</script>

<style scoped>
.quality-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.head-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.issue-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 10px;
}
.issue-card {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  padding: 10px 12px;
  cursor: pointer;
  transition: all 0.15s;
  background: var(--el-fill-color-blank);
}
.issue-card:hover {
  border-color: var(--el-color-primary-light-5);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
}
.issue-card.active {
  border-color: var(--el-color-primary);
  box-shadow: 0 0 0 1px var(--el-color-primary) inset;
}
.issue-card.sev-high .issue-count {
  color: var(--el-color-danger);
}
.issue-card.sev-medium .issue-count {
  color: var(--el-color-warning);
}
.issue-card.sev-low .issue-count {
  color: var(--el-text-color-regular);
}
.issue-label {
  font-size: 13px;
  color: var(--el-text-color-regular);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.issue-count {
  font-size: 26px;
  font-weight: 600;
  line-height: 1.3;
}
.issue-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.sev-tag {
  font-size: 11px;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--el-fill-color);
}
.go {
  color: var(--el-color-primary);
}
.ok {
  color: var(--el-color-success);
}
.hint {
  margin-top: 10px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.6;
}
.cur-issue {
  margin-left: 8px;
}
.cur-all {
  font-size: 12px;
  font-weight: normal;
  color: var(--el-text-color-secondary);
  margin-left: 6px;
}
.pagination {
  margin-top: 12px;
  justify-content: flex-end;
}
</style>
