<!--
  档案变更历史时间线。

  从 person/detail.vue 里抽出来：详情页原本 780 多行，一半是「照片 + 表单 + 变更历史」三块
  互不相干的东西堆在一起，改任何一块都要在长文件里翻。变更历史是纯展示（输入只有 changes
  数组），天然可独立，抽出来之后详情页只留一行 <ChangeTimeline :changes="changes" />。

  后端 /persons/:id 的 changes 是 person_change_log 最近 50 条，字段为数据库列名
  （birth_date 这种），所以中文映射表在这里，不散到页面里。
-->
<template>
  <el-timeline v-if="changes.length" class="change-timeline">
    <el-timeline-item
      v-for="(c, i) in changes"
      :key="i"
      :type="changeTypeTag(c.change_type)"
      :timestamp="formatTime(c.created_at)"
      placement="top"
    >
      <div class="change-line">
        <el-tag size="small" :type="changeTypeTag(c.change_type)">{{ typeLabel(c.change_type) }}</el-tag>
        <span class="change-field">{{ fieldLabel(c.field_name) }}</span>
        <span class="change-old">{{ displayValue(c.field_name, c.old_value) }}</span>
        <span class="change-arrow">→</span>
        <span class="change-new">{{ displayValue(c.field_name, c.new_value) }}</span>
      </div>
      <div v-if="c.reason" class="change-reason">原因：{{ c.reason }}</div>
    </el-timeline-item>
  </el-timeline>
  <el-empty v-else description="暂无变更记录" :image-size="60" />
</template>

<script setup lang="ts">
import { formatTime, genderLabel, relationLabel } from '@/utils/format';
import { statusLabel } from '@/utils/personStatus';
import type { PersonChangeRow } from '@/types';

defineProps<{ changes: PersonChangeRow[] }>();

const TYPE_LABELS: Record<string, string> = {
  CREATE: '新增',
  UPDATE: '更新',
  STATUS_CHANGE: '状态变更',
  TAG: '标签',
};

function typeLabel(t: string): string {
  return TYPE_LABELS[t] || t;
}

/** 时间线圆点颜色：新增绿、状态变更橙、标签蓝、其余灰 */
function changeTypeTag(t: string): 'success' | 'warning' | 'primary' | 'info' {
  if (t === 'CREATE') return 'success';
  if (t === 'STATUS_CHANGE') return 'warning';
  if (t === 'TAG') return 'primary';
  return 'info';
}

/**
 * 字段名 → 中文。后端 change_log 存的是数据库列名（birth_date 这种），
 * 直接摊给用户看等于让人读 SQL；同时兼容驼峰写法，避免前后端命名调整后这里静默漏译。
 */
const FIELD_LABELS: Record<string, string> = {
  name: '姓名',
  former_name: '曾用名',
  formerName: '曾用名',
  gender: '性别',
  birth_date: '出生日期',
  birthDate: '出生日期',
  id_card: '身份证号',
  idCard: '身份证号',
  phone: '手机号',
  phone_backup: '备用电话',
  phoneBackup: '备用电话',
  hukou_address: '户籍地址',
  hukouAddress: '户籍地址',
  live_address: '居住地址',
  liveAddress: '居住地址',
  village: '所属村庄',
  grid_id: '所属网格',
  gridId: '所属网格',
  family_id: '所属家庭',
  familyId: '所属家庭',
  relation: '与户主关系',
  status: '人员状态',
  remark: '备注',
  person_no: '档案编号',
  personNo: '档案编号',
  bank_account: '银行账号',
  bankAccount: '银行账号',
  subsidy_amount: '补贴金额',
  subsidyAmount: '补贴金额',
  family_condition: '家庭状况',
  familyCondition: '家庭状况',
  health_assessment: '健康评估',
  healthAssessment: '健康评估',
  enlist_date: '入伍时间',
  enlistDate: '入伍时间',
  discharge_date: '退伍时间',
  dischargeDate: '退伍时间',
  preferential_identity: '系统内身份类别',
  preferentialIdentity: '系统内身份类别',
};

function fieldLabel(f: string): string {
  return FIELD_LABELS[f] || f;
}

/** 值的中文呈现：状态码、性别码、关系码都要翻译，空值统一破折号 */
function displayValue(field: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  const v = String(value);
  if (field === 'status') return statusLabel(v);
  if (field === 'gender') return genderLabel(v);
  if (field === 'relation') return relationLabel(v);
  return v;
}
</script>

<style scoped>
.change-timeline {
  padding-left: 4px;
  max-height: 360px;
  overflow-y: auto;
}
.change-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: var(--font-size-sm);
}
.change-field {
  color: var(--el-text-color-secondary);
}
.change-old {
  color: var(--el-text-color-secondary);
  text-decoration: line-through;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.change-arrow {
  color: var(--el-text-color-placeholder);
}
.change-new {
  color: var(--el-color-primary);
  font-weight: 600;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.change-reason {
  margin-top: 2px;
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
}
</style>
