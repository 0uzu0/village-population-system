<template>
  <div class="status-rules">
    <el-alert type="info" :closable="false" show-icon class="hint">
      <template #title>状态联动规则</template>
      人员状态变更时，按规则自动为其打上或移除标签。例如「迁出 → 移除户籍人口标签」。
      没有规则时，系统只按代码里的内置逻辑处理。
    </el-alert>

    <div class="toolbar">
      <el-button type="primary" :icon="'Plus'" @click="openCreate">新增规则</el-button>
      <el-button :icon="'Refresh'" :loading="loading" @click="load">刷新</el-button>
      <el-button v-if="!rules.length" :icon="'Download'" :loading="seeding" @click="seedDefaults">
        写入默认规则
      </el-button>
    </div>

    <el-table v-loading="loading" :data="rules" border stripe empty-text="还没有联动规则">
      <el-table-column label="触发状态" width="120">
        <template #default="{ row }">
          <span v-if="row.fromStatus" :class="['st', `st-${row.fromStatus}`]">{{ statusLabel(row.fromStatus) }}</span>
          <span v-else class="any">任意状态</span>
        </template>
      </el-table-column>
      <el-table-column label="变更为" width="120">
        <template #default="{ row }">
          <span :class="['st', `st-${row.toStatus}`]">{{ statusLabel(row.toStatus) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="动作" width="100">
        <template #default="{ row }">
          <el-tag :type="row.action === 'ENABLE' ? 'success' : 'warning'" size="small">
            {{ row.action === 'ENABLE' ? '打上标签' : '移除标签' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="tagName" label="标签" min-width="140">
        <template #default="{ row }">{{ row.tagName || `标签 #${row.tagId}` }}</template>
      </el-table-column>
      <el-table-column prop="remark" label="备注" min-width="160" show-overflow-tooltip />
      <el-table-column label="启用" width="80">
        <template #default="{ row }">
          <el-switch :model-value="row.enabled === 1" @change="(v: string | number | boolean) => toggleEnabled(row as StatusLinkRule, v)" />
        </template>
      </el-table-column>
      <el-table-column label="操作" width="140" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openEdit(row as StatusLinkRule)">编辑</el-button>
          <el-button link type="danger" @click="remove(row as StatusLinkRule)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog v-model="dialog" :title="editing ? '编辑联动规则' : '新增联动规则'" width="520px">
      <el-form ref="formRef" :model="form" :rules="formRules" label-width="100px">
        <el-form-item label="触发状态">
          <el-select v-model="form.fromStatus" placeholder="任意状态" clearable class="w-full">
            <el-option v-for="s in STATUS_OPTIONS" :key="s.value" :label="s.label" :value="s.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="变更为" prop="toStatus">
          <el-select v-model="form.toStatus" placeholder="请选择" class="w-full">
            <el-option v-for="s in STATUS_OPTIONS" :key="s.value" :label="s.label" :value="s.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="标签" prop="tagId">
          <el-select v-model="form.tagId" filterable placeholder="请选择标签" class="w-full">
            <el-option v-for="t in tagOptions" :key="t.id" :label="t.name" :value="t.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="动作" prop="action">
          <el-radio-group v-model="form.action">
            <el-radio value="ENABLE">打上标签</el-radio>
            <el-radio value="DISABLE">移除标签</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="form.remark" maxlength="255" show-word-limit placeholder="说明这条规则的用途" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox, type FormInstance, type FormRules } from 'element-plus';
import { statusRuleApi, tagApi } from '@/api';
import { STATUS_OPTIONS, statusLabel } from '@/utils/personStatus';
import type { StatusLinkRule } from '@/types';

interface RuleRow {
  id: number;
  fromStatus: string | null;
  toStatus: string;
  tagId: number;
  tagName?: string | null;
  action: 'ENABLE' | 'DISABLE';
  remark?: string | null;
  enabled: number;
}

const rules = ref<RuleRow[]>([]);
const loading = ref(false);
const seeding = ref(false);
const saving = ref(false);
const dialog = ref(false);
const editing = ref<RuleRow | null>(null);
const formRef = ref<FormInstance>();
const tagOptions = ref<Array<{ id: number; name: string }>>([]);

const form = reactive({
  fromStatus: '' as string | null,
  toStatus: '' as string,
  tagId: undefined as number | undefined,
  action: 'DISABLE' as 'ENABLE' | 'DISABLE',
  remark: '',
});

const formRules: FormRules = {
  toStatus: [{ required: true, message: '请选择变更后的状态', trigger: 'change' }],
  tagId: [{ required: true, message: '请选择标签', trigger: 'change' }],
};

async function load(): Promise<void> {
  loading.value = true;
  try {
    const res = await statusRuleApi.list();
    // 后端 data 直接是数组（不是 {list}），迁移未执行时返回空数组
    rules.value = (res.data as unknown as RuleRow[]) || [];
  } finally {
    loading.value = false;
  }
}

async function loadTags(): Promise<void> {
  const res = await tagApi.definitions({ page: 1, pageSize: 200 });
  const list = (res.data as { list?: Array<{ id: number; name: string }> }).list || [];
  tagOptions.value = list.map((t) => ({ id: t.id, name: t.name }));
}

function resetForm(): void {
  form.fromStatus = '';
  form.toStatus = '';
  form.tagId = undefined;
  form.action = 'DISABLE';
  form.remark = '';
}

function openCreate(): void {
  editing.value = null;
  resetForm();
  dialog.value = true;
}

function openEdit(row: StatusLinkRule): void {
  // fromStatus 允许缺省（= 任意状态触发），表格里统一按 null 呈现，避免 undefined 漏进表单校验
  editing.value = { ...row, fromStatus: row.fromStatus ?? null };
  form.fromStatus = row.fromStatus || '';
  form.toStatus = row.toStatus;
  form.tagId = row.tagId;
  form.action = row.action;
  form.remark = row.remark || '';
  dialog.value = true;
}

async function save(): Promise<void> {
  const valid = await formRef.value?.validate().catch(() => false);
  if (!valid) return;
  saving.value = true;
  try {
    const payload = {
      fromStatus: form.fromStatus || null,
      toStatus: form.toStatus,
      tagId: form.tagId,
      action: form.action,
      remark: form.remark || null,
    };
    if (editing.value) await statusRuleApi.update(editing.value.id, payload);
    else await statusRuleApi.create(payload);
    ElMessage.success('已保存');
    dialog.value = false;
    await load();
  } catch {
    // 错误提示由请求拦截器统一弹出
  } finally {
    saving.value = false;
  }
}

async function toggleEnabled(row: StatusLinkRule, value: string | number | boolean): Promise<void> {
  const on = value === true || value === 1 || value === '1';
  try {
    await statusRuleApi.update(row.id, { enabled: on ? 1 : 0 });
    row.enabled = on ? 1 : 0;
  } catch {
    await load();
  }
}

async function remove(row: StatusLinkRule): Promise<void> {
  const ok = await ElMessageBox.confirm(
    `确定删除「${statusLabel(row.toStatus)} → ${row.tagName || `标签 #${row.tagId}`}」这条规则吗？`,
    '删除联动规则',
    { type: 'warning' }
  ).catch(() => false);
  if (!ok) return;
  await statusRuleApi.remove(row.id);
  ElMessage.success('已删除');
  await load();
}

async function seedDefaults(): Promise<void> {
  seeding.value = true;
  try {
    await statusRuleApi.seed();
    ElMessage.success('已写入默认规则');
    await load();
  } finally {
    seeding.value = false;
  }
}

onMounted(async () => {
  await Promise.all([load(), loadTags()]);
});
</script>

<style scoped>
.status-rules .hint {
  margin-bottom: 12px;
}
.toolbar {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}
.w-full {
  width: 100%;
}
.st {
  display: inline-block;
  padding: 0 8px;
  border-radius: 10px;
  font-size: 12px;
  line-height: 20px;
}
.st-NORMAL {
  color: #15803d;
  background: #dcfce7;
}
.st-MOVED_IN {
  color: #1d4ed8;
  background: #dbeafe;
}
.st-MOVED_OUT {
  color: #b45309;
  background: #fef3c7;
}
.st-DEAD {
  color: #6b7280;
  background: #f3f4f6;
}
.any {
  color: #6b7280;
  font-size: 12px;
}
</style>
