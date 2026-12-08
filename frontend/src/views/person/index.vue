<template>
  <div class="person-page">
    <!-- 标题 -->
    <div class="vp-page-header">
      <div>
        <h2 class="vp-page-title">人口档案</h2>
        <div class="vp-page-subtitle">共 {{ total }} 名村民 · 支持多条件筛选与标签检索</div>
      </div>
      <div class="actions">
        <el-button type="primary" v-if="auth.hasPermission('person:create')" @click="openCreate">
          <el-icon><Plus /></el-icon>新增人员
        </el-button>
      </div>
    </div>

    <!-- 搜索与筛选 -->
    <div class="vp-container">
      <div class="vp-search-bar">
        <el-input v-model="query.keyword" placeholder="搜索姓名 / 身份证号 / 手机号 / 地址" clearable style="width: 300px" @keyup.enter="doSearch" @clear="doSearch">
          <template #prefix><el-icon><Search /></el-icon></template>
        </el-input>
        <el-select v-model="query.gender" placeholder="性别" clearable style="width: 100px" @change="doSearch">
          <el-option label="男" value="MALE" /><el-option label="女" value="FEMALE" />
        </el-select>
        <el-select v-model="query.gridId" placeholder="网格" clearable filterable style="width: 140px" @change="doSearch">
          <el-option v-for="g in options.grids" :key="g.id" :label="g.name" :value="g.id" />
        </el-select>
        <el-select v-model="query.villages" placeholder="村庄" clearable filterable multiple collapse-tags style="width: 160px" @change="doSearch">
          <el-option v-for="v in options.villages" :key="v.name" :label="v.name" :value="v.name" />
        </el-select>
        <el-select v-model="query.status" placeholder="状态" clearable style="width: 110px" @change="doSearch">
          <el-option v-for="s in STATUS_OPTIONS" :key="s.value" :label="s.label" :value="s.value" />
        </el-select>
        <el-checkbox v-model="activeOnly" style="margin-left: 4px" @change="doSearch">只看在册</el-checkbox>
        <el-button type="primary" @click="doSearch"><el-icon><Search /></el-icon>查询</el-button>
        <el-button @click="resetQuery">重置</el-button>
      </div>

      <!-- 批量操作 -->
      <div class="vp-toolbar">
        <div class="batch-left">
          <span class="selected-info">已选 <b>{{ selectedIds.size }}</b> 人（跨页保留）</span>
          <el-button v-if="selectedIds.size && auth.hasPermission('tag:manage')" size="small" @click="openBatchTag">
            批量打标签
          </el-button>
          <el-button v-if="selectedIds.size && auth.hasPermission('person:edit')" size="small" @click="openBatchTransfer">
            批量转网格
          </el-button>
          <el-button v-if="selectedIds.size && auth.hasPermission('person:status')" size="small" @click="openBatchStatus">
            变更状态
          </el-button>
          <el-button
            v-if="selectedIds.size && auth.hasPermission('person:edit')"
            size="small" type="danger" plain @click="removeSelected"
          >
            批量删除
          </el-button>
        </div>
        <el-dropdown trigger="click" @command="onColumnCommand">
          <el-button size="small"><el-icon><Operation /></el-icon>列显隐</el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item v-for="c in columns" :key="c.prop" :command="c.prop">
                {{ c.visible ? '✓ ' : '' }}{{ c.label }}
              </el-dropdown-item>
              <el-dropdown-item divided command="__reset__">恢复默认列</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>

      <!-- 表格 -->
      <el-table
        :data="list"
        v-loading="loading"
        row-key="id"
        height="560"
        @selection-change="onSelectionChange"
        @sort-change="onSortChange"
        border
      >
        <el-table-column type="selection" width="44" reserve-selection />
        <el-table-column v-if="isColVisible('name')" prop="name" label="姓名" width="90" fixed sortable="custom">
          <template #default="{ row }">
            <el-link type="primary" @click="$router.push(toPersonDetail(route, row.id))">{{ row.name }}</el-link>
          </template>
        </el-table-column>
        <el-table-column v-if="isColVisible('gender')" prop="gender" label="性别" width="60">
          <template #default="{ row }">{{ genderLabel(row.gender) }}</template>
        </el-table-column>
        <el-table-column v-if="isColVisible('id_card')" prop="idCard" label="身份证号" width="180" show-overflow-tooltip>
          <template #default="{ row }">{{ row.idCard || '—' }}</template>
        </el-table-column>
        <el-table-column v-if="isColVisible('age')" prop="age" label="年龄" width="70" sortable="custom" />
        <el-table-column v-if="isColVisible('phone')" prop="phone" label="联系电话" width="120">
          <template #default="{ row }">{{ row.phone || '—' }}</template>
        </el-table-column>
        <el-table-column v-if="isColVisible('phone_backup')" prop="phoneBackup" label="备用手机号" width="130">
          <template #default="{ row }">{{ row.phoneBackup || '—' }}</template>
        </el-table-column>
        <el-table-column v-if="isColVisible('hukou_address')" prop="hukouAddress" label="户籍地址" min-width="220" show-overflow-tooltip>
          <template #default="{ row }">{{ row.hukouAddress || '—' }}</template>
        </el-table-column>
        <el-table-column v-if="isColVisible('live_address')" prop="liveAddress" label="实际居住地址" min-width="220" show-overflow-tooltip>
          <template #default="{ row }">{{ row.liveAddress || '—' }}</template>
        </el-table-column>
        <el-table-column v-if="isColVisible('grid_name')" prop="gridName" label="所属网格" width="110">
          <template #default="{ row }">{{ row.gridName || '—' }}</template>
        </el-table-column>
        <el-table-column v-if="isColVisible('status')" prop="status" label="状态" width="80">
          <template #default="{ row }">
            <el-tag size="small" :type="statusTag(row.status)">{{ statusLabel(row.status) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column v-if="isColVisible('tags')" label="人口标签" min-width="200">
          <template #default="{ row }">
            <TagPill v-for="t in row.tags.slice(0, 3)" :key="t.id" :name="t.name" :color="t.color" style="margin-right: 4px" />
            <el-tag v-if="row.tags.length > 3" size="small" type="info">+{{ row.tags.length - 3 }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column v-if="isColVisible('updated_at')" prop="updatedAt" label="更新时间" width="160" sortable="custom">
          <template #default="{ row }">{{ formatTime(row.updatedAt) }}</template>
        </el-table-column>
        <!--
          操作列只保留「查看类」动作：编辑已按需求收进人口详情页
          （详情页顶部「编辑」按钮），列表里再放一个入口只会让两处表单分叉。
        -->
        <el-table-column label="操作" width="220" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click="$router.push(toPersonDetail(route, row.id))">详情</el-button>
            <el-button v-if="auth.hasPermission('person:status')" link type="primary" size="small" @click="openStatus(row)">状态</el-button>
            <el-button v-if="auth.hasPermission('tag:manage')" link type="primary" size="small" @click="openTagManager(row)">标签</el-button>
            <el-button
              v-if="auth.hasPermission('person:delete')"
              link type="danger" size="small" @click="removePerson(row)"
            >删除</el-button>
          </template>
        </el-table-column>
      </el-table>

      <!-- 分页 -->
      <div class="pagination">
        <el-pagination
          v-model:current-page="query.page"
          v-model:page-size="query.pageSize"
          :total="total"
          :page-sizes="[20, 50, 100]"
          layout="total, sizes, prev, pager, next, jumper"
          @current-change="load"
          @size-change="doSearch"
        />
      </div>
    </div>

    <!-- 新增人员弹窗（编辑已移至人口详情页，共用同一个表单组件） -->
    <PersonFormDialog v-model="formVisible" :person-id="formPersonId" @saved="load" />

    <!-- 标签管理弹窗 -->
    <el-dialog v-model="tagVisible" :title="`标签管理 - ${tagTarget?.name || ''}`" width="520px">
      <div class="tag-manager">
        <div class="tag-add">
          <el-select v-model="tagForm.tagId" placeholder="选择标签" filterable style="flex: 1">
            <el-option v-for="t in personTags" :key="t.id" :label="t.name" :value="t.id" />
          </el-select>
          <el-button type="primary" @click="addTag">添加</el-button>
        </div>
        <el-divider>当前标签</el-divider>
        <div v-if="tagTarget?.tags?.length" class="tag-list">
          <el-tag
            v-for="t in tagTarget.tags"
            :key="t.linkId"
            closable
            :color="t.color"
            style="color: #fff; margin: 4px"
            @close="removeTag(t.linkId)"
          >{{ t.name }}</el-tag>
        </div>
        <el-empty v-else description="暂无标签" :image-size="60" />
      </div>
    </el-dialog>

    <!-- 批量打标签弹窗 -->
    <el-dialog v-model="batchTagVisible" title="批量打标签" width="480px">
      <el-alert :title="`将对已选的 ${selectedIds.size} 人执行操作，请二次确认`" type="warning" :closable="false" style="margin-bottom: 16px" />
      <el-form label-width="80px">
        <el-form-item label="操作"><el-radio-group v-model="batchTagForm.action"><el-radio value="ADD">添加标签</el-radio><el-radio value="REMOVE">移除标签</el-radio></el-radio-group></el-form-item>
        <el-form-item label="标签"><el-select v-model="batchTagForm.tagIds" multiple filterable style="width: 100%" @change="onBatchTagsChange"><el-option v-for="t in personTags" :key="t.id" :label="t.name" :value="t.id" /></el-select></el-form-item>
        <el-form-item v-if="batchTagForm.action === 'ADD'" label=" ">
          <div style="font-size: 12px; color: #909399; line-height: 1.5">户籍人口与流动人口互斥（总人口 = 户籍 + 流动）；同时选择时只保留户籍人口</div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="batchTagVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitBatchTag">确认执行</el-button>
      </template>
    </el-dialog>

    <!-- 批量转网格弹窗 -->
    <el-dialog v-model="transferVisible" title="批量转网格" width="480px">
      <el-form label-width="80px">
        <el-form-item label="目标网格"><el-select v-model="transferForm.targetGridId" filterable style="width: 100%"><el-option v-for="g in options.grids" :key="g.id" :label="g.name" :value="g.id" /></el-select></el-form-item>
        <el-form-item label="原因"><el-input v-model="transferForm.reason" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="transferVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitTransfer">确认转移</el-button>
      </template>
    </el-dialog>

    <!-- 状态变更弹窗（单条 / 批量共用） -->
    <StatusChangeDialog v-model="statusVisible" :persons="statusTargets" @done="load" />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted, computed } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { personApi, tagApi, gridApi } from '@/api';
import { useAuthStore } from '@/stores/auth';
import { toPersonDetail } from '@/utils/nav';
import { STATUS_OPTIONS, statusLabel, statusTagType } from '@/utils/personStatus';
import { formatTime, genderLabel } from '@/utils/format';
import { useListUrlSync } from '@/composables/useListUrlSync';
import { useColumnVisibility } from '@/composables/useColumnVisibility';
import TagPill from '@/components/TagPill.vue';
import StatusChangeDialog from '@/components/StatusChangeDialog.vue';
import PersonFormDialog from '@/components/PersonFormDialog.vue';

const route = useRoute();
import type { PersonItem } from '@/types';

const auth = useAuthStore();
const loading = ref(false);
const saving = ref(false);
const list = ref<PersonItem[]>([]);
const total = ref(0);
const selectedIds = ref<Set<number>>(new Set());
const options = reactive({ grids: [] as any[], families: [] as any[], villages: [] as any[] });
const commonTags = ref<any[]>([]);

/** 只看在册（默认开启）：隐藏已迁出/已死亡的历史档案，勾选状态筛选时以后者为准 */
const activeOnly = ref(true);

/**
 * 查询条件与地址栏同步：新增筛选字段时只要往 fields 里加一行，
 * 就会自动获得「写入 URL / 从 URL 还原 / 重置 / 组装请求参数」四件事。
 */
const {
  query,
  syncUrl,
  restoreQuery,
  resetQuery: resetQueryState,
  buildParams,
} = useListUrlSync({
  path: '/persons',
  initial: () => ({
    page: 1,
    pageSize: 20,
    keyword: '',
    gender: '',
    gridId: null as number | null,
    villages: [] as string[],
    status: '',
    sortBy: '',
    sortOrder: '',
  }),
  fields: [
    { key: 'keyword' },
    { key: 'gender' },
    { key: 'gridId', type: 'number' },
    { key: 'villages', type: 'stringArray' },
    { key: 'status' },
  ],
  extras: { activeOnly: { ref: activeOnly, defaultValue: true } },
});

/** 状态变更弹窗目标人员（单条或批量） */
const statusVisible = ref(false);
const statusTargets = ref<{ id: number; name: string; status?: string }[]>([]);
function openStatus(row: any) {
  statusTargets.value = [{ id: row.id, name: row.name, status: row.status }];
  statusVisible.value = true;
}
function openBatchStatus() {
  const rows = list.value.filter((r: any) => selectedIds.value.has(r.id));
  if (!rows.length) { ElMessage.warning('请先在列表中选择人员'); return; }
  statusTargets.value = rows.map((r: any) => ({ id: r.id, name: r.name, status: r.status }));
  statusVisible.value = true;
}

const personTags = computed(() => commonTags.value.filter((t: any) => t.object_type === 'PERSON' && t.enabled === 1));

/**
 * 标签互斥（数据驱动）：
 * 后端在标签字典里下发了 exclusive_group（互斥组）与 exclusive_priority
 *（组内优先级，数字越小越优先），前端只按这两列过滤，不再认识
 * HUKOU_POP / FLOATING_POP 之类的具体编码。以后新增互斥组，
 * 在标签管理里配一下就生效，不用改这一页。
 *
 * 同组里保留优先级最高的一枚；优先级并列时保留先选的（用户先点的那侧）。
 */
function applyTagExclusivity(ids: number[]): { kept: number[]; removed: number[] } {
  const info = new Map(personTags.value.map((t: any) => [t.id, t]));
  const winnerOf = new Map<string, number>();
  const kept: number[] = [];
  const removed: number[] = [];

  for (const id of ids) {
    const tag: any = info.get(id);
    const group = tag?.exclusive_group;
    if (!group) {
      kept.push(id);
      continue;
    }
    const winnerId = winnerOf.get(group);
    if (winnerId === undefined) {
      winnerOf.set(group, id);
      kept.push(id);
      continue;
    }
    const winner: any = info.get(winnerId);
    const myPriority = Number(tag?.exclusive_priority ?? 100);
    const winnerPriority = Number(winner?.exclusive_priority ?? 100);
    if (myPriority < winnerPriority) {
      const at = kept.indexOf(winnerId);
      if (at >= 0) kept[at] = id;
      removed.push(winnerId);
      winnerOf.set(group, id);
    } else {
      removed.push(id);
    }
  }
  return { kept, removed };
}

function tagNamesOf(ids: number[]): string {
  return ids
    .map((id) => personTags.value.find((t: any) => t.id === id)?.name)
    .filter(Boolean)
    .join('、');
}

function onBatchTagsChange(val: number[]) {
  if (batchTagForm.action !== 'ADD') return;
  const { kept, removed } = applyTagExclusivity(val || []);
  if (removed.length) {
    ElMessage.warning(`标签互斥：已自动取消「${tagNamesOf(removed)}」`);
  }
  batchTagForm.tagIds = kept;
}

/* 列显隐：默认不展示「编号」「所属家庭」，改为展示户籍/居住地址 */
const DEFAULT_COLUMNS = [
  { prop: 'name', label: '姓名', visible: true },
  { prop: 'gender', label: '性别', visible: true },
  { prop: 'id_card', label: '身份证号', visible: true },
  { prop: 'age', label: '年龄', visible: true },
  { prop: 'phone', label: '联系电话', visible: true },
  { prop: 'phone_backup', label: '备用手机号', visible: true },
  { prop: 'hukou_address', label: '户籍地址', visible: true },
  { prop: 'live_address', label: '实际居住地址', visible: true },
  { prop: 'grid_name', label: '所属网格', visible: true },
  { prop: 'status', label: '状态', visible: true },
  { prop: 'tags', label: '人口标签', visible: true },
  { prop: 'updated_at', label: '更新时间', visible: true },
];

// 显隐持久化到 localStorage；读取时以默认列为准归并，后续增删列不会被旧缓存打乱
const { columns, isColVisible, toggleColumn, resetColumns } = useColumnVisibility(
  'person:columns',
  DEFAULT_COLUMNS
);

/** 列显隐下拉的统一入口：普通项切换显隐，「恢复默认列」重置 */
function onColumnCommand(prop: string) {
  if (prop === '__reset__') resetColumns();
  else toggleColumn(prop);
}

/** 新增人员弹窗：personId 为 null 表示新增。编辑入口在人口详情页，与这里共用同一表单组件 */
const formVisible = ref(false);
const formPersonId = ref<number | null>(null);

const tagVisible = ref(false);
const tagTarget = ref<any>(null);
const tagForm = reactive({ tagId: null as number | null });

const batchTagVisible = ref(false);
const batchTagForm = reactive({ action: 'ADD', tagIds: [] as number[] });

const transferVisible = ref(false);
const transferForm = reactive({ targetGridId: null as number | null, reason: '' });


function statusTag(s: string): any { return statusTagType(s); }

/**
 * 列表查询。请求参数由 buildParams() 统一组装（数组字段转逗号串、布尔开关转 'true'/'false'），
 * 查询完把条件写回地址栏，从详情页返回时才能还原现场。
 */
async function load() {
  loading.value = true;
  try {
    const res = await personApi.list(buildParams());
    list.value = res.data.list;
    total.value = res.data.total;
    syncUrl();
  } finally {
    loading.value = false;
  }
}

function doSearch() { query.page = 1; load(); }

/** 重置筛选（含「只看在册」开关）并重新查询 */
function resetQuery() {
  resetQueryState();
  load();
}

function onSelectionChange(rows: any[]) {
  selectedIds.value = new Set(rows.map((r) => r.id));
}
function onSortChange({ prop, order }: any) {
  if (order === 'ascending') { query.sortBy = prop === 'name' ? 'name' : prop; query.sortOrder = 'asc'; }
  else if (order === 'descending') { query.sortBy = prop; query.sortOrder = 'desc'; }
  else { query.sortBy = ''; query.sortOrder = ''; }
  load();
}

function openCreate() {
  formPersonId.value = null;
  formVisible.value = true;
}

async function openTagManager(row: any) {
  const detail = await personApi.detail(row.id);
  tagTarget.value = detail.data;
  tagVisible.value = true;
}
async function addTag() {
  if (!tagForm.tagId || !tagTarget.value) return;
  await personApi.addTag(tagTarget.value.id, { tagId: tagForm.tagId });
  ElMessage.success('标签已添加');
  const d = await personApi.detail(tagTarget.value.id);
  tagTarget.value = d.data;
}
async function removeTag(linkId: number) {
  if (!tagTarget.value) return;
  await personApi.removeTag(tagTarget.value.id, linkId);
  ElMessage.success('标签已移除');
  const d = await personApi.detail(tagTarget.value.id);
  tagTarget.value = d.data;
}

/** 删除单个人员（物理删除，不可恢复） */
async function removePerson(row: any) {
  try {
    await ElMessageBox.confirm(
      `将物理删除人员「${row.name}」及其身份证号、手机号、标签、家庭成员关系、残疾档案与全部变更记录，且不可恢复。\n\n注意：死亡、迁出请使用「状态」功能登记，不要删除人员。\n\n是否确认删除？`,
      '删除确认（不可恢复）',
      { type: 'error', confirmButtonText: '确认删除', cancelButtonText: '取消' }
    );
  } catch { return; }
  await personApi.remove(row.id);
  ElMessage.success('人员已删除');
  selectedIds.value.delete(row.id);
  load();
}

/** 批量删除（物理删除，不可恢复） */
async function removeSelected() {
  const ids = Array.from(selectedIds.value);
  if (!ids.length) return;
  try {
    await ElMessageBox.confirm(
      `将删除已选的 ${ids.length} 名人员及其关联数据，且不可恢复。是否继续？`,
      '批量删除确认',
      { type: 'warning', confirmButtonText: '确认删除', cancelButtonText: '取消' }
    );
  } catch { return; }
  let failed = 0;
  for (const id of ids) {
    try { await personApi.remove(id); } catch { failed++; }
  }
  ElMessage[failed ? 'warning' : 'success'](failed ? `已完成，${failed} 条删除失败` : `已删除 ${ids.length} 名人员`);
  selectedIds.value.clear();
  load();
}

function openBatchTag() { batchTagVisible.value = true; }
async function submitBatchTag() {
  if (!batchTagForm.tagIds.length) { ElMessage.warning('请选择标签'); return; }
  saving.value = true;
  try {
    await personApi.batchTags({ personIds: Array.from(selectedIds.value), tagIds: batchTagForm.tagIds, action: batchTagForm.action });
    ElMessage.success('批量操作完成');
    batchTagVisible.value = false;
    load();
  } finally { saving.value = false; }
}

function openBatchTransfer() { transferVisible.value = true; }
async function submitTransfer() {
  if (!transferForm.targetGridId) { ElMessage.warning('请选择目标网格'); return; }
  saving.value = true;
  try {
    await gridApi.transferPerson({ personIds: Array.from(selectedIds.value), targetGridId: transferForm.targetGridId, reason: transferForm.reason });
    ElMessage.success('人员已转移');
    transferVisible.value = false;
    load();
  } finally { saving.value = false; }
}

onMounted(async () => {
  // 支持从网格/村庄概览页跳转过来时带入筛选条件（/persons?gridId=1 或 ?village=艾园村），
  // 也支持从人员详情返回时还原离开前的筛选与分页
  restoreQuery();
  load();
  const [opts, tags] = await Promise.all([
    personApi.options(),
    tagApi.definitions({ pageSize: 200, objectType: 'PERSON' }),
  ]);
  options.grids = opts.data.grids;
  options.families = opts.data.families;
  commonTags.value = tags.data.list;
  // 村庄下拉：取自人员档案中已有的村庄名，失败时静默降级为空（不影响人员列表本身）
  try {
    const vil: any = await gridApi.villages();
    options.villages = vil?.data?.list || [];
  } catch { options.villages = []; }
});
</script>

<style scoped>
.person-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.actions {
  display: flex;
  gap: 8px;
}
.batch-left {
  display: flex;
  align-items: center;
  gap: 12px;
}
.selected-info {
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
}
.selected-info b {
  color: var(--color-primary);
}
.pagination {
  display: flex;
  justify-content: flex-end;
  margin-top: 16px;
}
.hint {
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
  line-height: 1.5;
}
.tag-manager .tag-add {
  display: flex;
  gap: 8px;
}
.tag-list {
  padding: 4px 0;
}
</style>
