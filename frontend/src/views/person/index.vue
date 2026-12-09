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
        <!--
          标签是村里最常用的找人维度：低保、残疾、独居老人、党员都是标签。
          以前这些只能在「重点人群」页按标签筛，进了人口档案就只能靠关键词一个个搜，
          而关键词搜不到「谁有低保」这种身份属性。
        -->
        <el-select
          v-model="query.tagIds"
          placeholder="人员标签"
          multiple
          filterable
          collapse-tags
          collapse-tags-tooltip
          clearable
          style="width: 200px"
          @change="onTagsChange"
        >
          <el-option v-for="t in personTags" :key="t.id" :label="t.name" :value="t.id" />
        </el-select>
        <!--
          选了 2 个以上标签才需要区分「任一」还是「全部」：单个标签时两种模式结果相同，
          平时多摆一个下拉只会让人以为还得再选一次。默认「任一」，与后端一致。
        -->
        <el-select v-if="query.tagIds.length > 1" v-model="query.tagMode" style="width: 110px" @change="doSearch">
          <el-option label="任一标签" value="ANY" />
          <el-option label="全部标签" value="ALL" />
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
          <!-- 删除接口的权限是 person:delete（后端 router.delete 上写死），
               挂 person:edit 会让只有编辑权的人看见按钮、点下去每条都 403 -->
          <el-button
            v-if="selectedIds.size && auth.hasPermission('person:delete')"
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
          操作列：只保留 详情 / 删除。
          状态变更与标签维护已按需求回归到「人口详情」页：
            - 状态：详情页右上角「状态变更」按钮（StatusChangeDialog，可填生效日期/原因）；
            - 标签：详情页「编辑」弹窗里的人口标签多选（增/删都在那里维护）。
          列表页只保留查看类入口，行内不再放状态/标签下拉。
        -->
        <el-table-column label="操作" width="110" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click="$router.push(toPersonDetail(route, row.id))">详情</el-button>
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
import { personApi, tagApi, gridApi, qualityApi } from '@/api';
import { useAuthStore } from '@/stores/auth';
import { toPersonDetail } from '@/utils/nav';
import { STATUS_OPTIONS, statusLabel, statusTagType } from '@/utils/personStatus';

import { formatTime, genderLabel, escapeHtml } from '@/utils/format';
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
    tagIds: [] as number[],
    tagMode: 'ANY',
    status: '',
    sortBy: '',
    sortOrder: '',
  }),
  fields: [
    { key: 'keyword' },
    { key: 'gender' },
    { key: 'gridId', type: 'number' },
    { key: 'villages', type: 'stringArray' },
    { key: 'tagIds', type: 'numberArray' },
    // tagMode 是枚举：地址栏被手工改成别的值时按未设置处理，
    // 否则非法值会原样发给后端，把一次静默忽略变成 400。
    // 默认 ANY 不写进 URL，链接保持干净（?tagMode=ANY 属于噪声）。
    { key: 'tagMode', type: 'string', defaultValue: 'ANY', parse: (raw: string) => (['ANY', 'ALL'].includes(raw) ? raw : undefined) },
    { key: 'status' },
  ],
  extras: { activeOnly: { ref: activeOnly, defaultValue: true } },
});

/** 状态变更弹窗目标人员（批量；单条入口在人口详情页） */
const statusVisible = ref(false);
const statusTargets = ref<{ id: number; name: string; status?: string }[]>([]);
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

const batchTagVisible = ref(false);
const batchTagForm = reactive({ action: 'ADD', tagIds: [] as number[] });

const transferVisible = ref(false);
const transferForm = reactive({ targetGridId: null as number | null, reason: '' });


function statusTag(s: string): any { return statusTagType(s); }

/**
 * 列表查询。请求参数由 buildParams() 统一组装（数组字段转逗号串、布尔开关转 'true'/'false'），
 * 查询完把条件写回地址栏，从详情页返回时才能还原现场。
 */
// 请求序号守卫：搜索/翻页/筛选快速连点时，先发出的请求可能后返回，
// 若不加防护旧响应会覆盖新结果，列表与筛选条件对不上
let loadSeq = 0;
async function load() {
  const seq = ++loadSeq;
  loading.value = true;
  try {
    const res = await personApi.list(buildParams());
    if (seq !== loadSeq) return; // 已有更新的请求发出，旧响应作废
    list.value = res.data.list;
    total.value = res.data.total;
    syncUrl();
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

function doSearch() { query.page = 1; load(); }

/**
 * 标签选择变化：只剩 0/1 个标签时把「匹配方式」退回任一。
 *
 * 否则先选两个、切到「全部标签」，再删到只剩一个，地址栏里还挂着 tagMode=ALL：
 * 链接看着像多了一层筛选，实际与「任一」完全等价，复制给别人只会让人多问一句。
 */
function onTagsChange() {
  if (query.tagIds.length < 2) query.tagMode = 'ANY';
  doSearch();
}

/**
 * 重置筛选（含「只看在册」开关与标签条件）并重新查询。
 *
 * 标签条件再显式清一遍：resetQueryState() 是把 initial() 整体重放回 query，
 * 而 tagIds 是数组——一旦有人把初始值挪成共享常量，重放写回的就是同一个数组引用，
 * 用户重置后再改标签会串到上一次的筛选上（useListUrlSync 里专门警告过这个坑）。
 * 标签决定列表里还剩多少人，宁可多清一次，也不要出现「重置了但还是只剩几个人」。
 */
function resetQuery() {
  resetQueryState();
  query.tagIds = [];
  query.tagMode = 'ANY';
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

/** 批量删除（物理删除，不可恢复）：先预览会连带丢什么，确认后才逐个删除 */
async function removeSelected() {
  const ids = Array.from(selectedIds.value);
  if (!ids.length) return;
  if (!(await confirmBatchDelete(ids))) return;
  let failed = 0;
  for (const id of ids) {
    try { await personApi.remove(id); } catch { failed++; }
  }
  ElMessage[failed ? 'warning' : 'success'](failed ? `已完成，${failed} 条删除失败` : `已删除 ${ids.length} 名人员`);
  selectedIds.value.clear();
  load();
}

/**
 * 批量删除前的影响预览。
 *
 * 为什么先预览再删：删除是物理删除、不可恢复，补贴金额、标签与现场照片
 * 会一起没，事后从任何报表都反推不回来。花一次请求先看清楚，比事后解释便宜。
 *
 * 预览只是「尽力提醒」：没有 person:view 权限或接口报错时退回原来的一行确认框，
 * 不能因为提示拿不到就把删除能力锁死。
 */
async function confirmBatchDelete(ids: number[]): Promise<boolean> {
  let preview: any = null;
  try {
    const res: any = await qualityApi.batchPreview({ action: 'DELETE', ids });
    preview = res?.data || null;
  } catch {
    preview = null;
  }

  if (!preview) {
    try {
      await ElMessageBox.confirm(
        `将删除已选的 ${ids.length} 名人员及其关联数据，且不可恢复。是否继续？`,
        '批量删除确认',
        { type: 'warning', confirmButtonText: '确认删除', cancelButtonText: '取消' }
      );
      return true;
    } catch { return false; }
  }

  const found = Number(preview.found) || 0;
  const missing = ids.length - found;
  const parts: string[] = [`<div>将删除 <b>${found}</b> 人</div>`];
  // 预览只统计在册人员（后端 activeSql），所以差集既可能是被他人删掉，
  // 也可能是本来就已迁出/死亡——两种都提示，别让人误以为数据丢了。
  if (missing > 0) {
    parts.push(`<div style="color:#E6A23C">其中 ${missing} 人已不存在或已不在册，可能已被他人删除</div>`);
  }
  if (found === 0) {
    parts.push('<div style="color:#E6A23C">预览没有匹配到在册人员，但删除仍会按所选人员执行</div>');
  }

  const lost = (preview.breakdown || []).filter((b: any) => Number(b.count) > 0);
  if (lost.length) {
    const items = lost.map((b: any) => `<li>${escapeHtml(b.label)} ${Number(b.count)} 人</li>`).join('');
    parts.push(`<div style="margin-top:8px">会连带清除：</div><ul style="margin:4px 0 0 18px;padding:0">${items}</ul>`);
  }

  // 姓名/村庄来自数据库，拼进 HTML 前必须转义（dangerouslyUseHTMLString 不转义等于执行库里的字符串）
  const samples = (preview.samples || []).slice(0, 5);
  if (samples.length) {
    const names = samples
      .map((s: any) => `${escapeHtml(s.name)}${s.village ? `（${escapeHtml(s.village)}）` : ''}`)
      .join('、');
    parts.push(`<div style="margin-top:8px">例如：${names}${found > samples.length ? ' 等' : ''}</div>`);
  }

  const warns = (preview.warnings || []).filter(Boolean);
  if (warns.length) {
    parts.push(`<div style="margin-top:8px;color:#909399">${warns.map((w: string) => escapeHtml(w)).join('<br/>')}</div>`);
  }
  parts.push('<div style="margin-top:8px;font-weight:600;color:#F56C6C">删除后不可恢复。</div>');

  try {
    await ElMessageBox.confirm(parts.join(''), '批量删除确认（不可恢复）', {
      dangerouslyUseHTMLString: true,
      type: 'error',
      confirmButtonText: '确认删除',
      cancelButtonText: '取消',
    });
    return true;
  } catch { return false; }
}

/* ---------------- 批量操作 ---------------- */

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
</style>
