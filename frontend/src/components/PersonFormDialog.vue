<template>
  <!--
    人员档案表单（新增 / 编辑共用）。

    为什么抽成组件：原先这张表单长在「人口档案」列表页里，编辑入口也在列表页的操作列。
    v2.6.0 起按需求把编辑入口挪到「人口详情」页（列表操作列只保留查看类操作），
    如果两处各写一份表单，字段一多必然漂移——补贴/残疾/标签三块共约 40 个控件。
    因此把表单连同「回填详情 / 标签互斥 / 乐观锁提交」整套逻辑收到这里，
    列表页只用它做「新增」，详情页用它做「编辑」。

    destroy-on-close：关闭即销毁弹窗内的组件实例与 DOM。
    不开的话每次关闭只是隐藏，几十个表单组件（含几百个家庭 option）连同它们的
    watcher 常驻内存，反复开关会越堆越多，最终把主线程拖垮、点侧边栏跳转卡死。

    tab 加 lazy：三个页签共约 40 个表单控件，默认会一次性全部渲染，
    首次打开要现建这么多组件，所以刷新后第一次打开特别卡。
    懒加载后只渲染当前页签，首次打开只需建「基本信息」这一屏。
  -->
  <el-dialog
    :model-value="modelValue"
    :title="isEdit ? '编辑人员' : '新增人员'"
    width="720px"
    top="6vh"
    destroy-on-close
    @update:model-value="(v: boolean) => emit('update:modelValue', v)"
    @open="onOpen"
  >
    <el-tabs v-model="formTab" class="form-tabs" v-loading="loadingForm">
      <el-tab-pane label="基本信息" name="basic" lazy>
        <el-form :model="form" label-width="100px">
          <el-row :gutter="16">
            <el-col :span="12"
              ><el-form-item label="姓名" required><el-input ref="nameInputRef" v-model="form.name" placeholder="回车跳到身份证号" @keyup.enter="focusIdCard" /></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="曾用名"><el-input v-model="form.formerName" /></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="性别"
                ><el-radio-group v-model="form.gender"
                  ><el-radio value="MALE">男</el-radio><el-radio value="FEMALE">女</el-radio></el-radio-group
                ></el-form-item
              ></el-col
            >
            <el-col :span="12">
              <el-form-item label="身份证号"
                ><el-input
                  ref="idCardInputRef"
                  v-model="form.idCard"
                  placeholder="选填，自动校验"
                  @keyup.enter="saveForm"
              /></el-form-item>
            </el-col>
            <el-col :span="12">
              <el-form-item label="出生日期">
                <div style="width: 100%">
                  <el-date-picker
                    v-model="form.birthDate"
                    type="date"
                    value-format="YYYY-MM-DD"
                    style="width: 100%"
                    :disabled="!!idCardBirth"
                    placeholder="无身份证时手动填写"
                  />
                  <div class="hint">
                    {{ idCardBirth ? '以身份证号为准，自动带出' : '填写身份证号后自动带出（年龄按身份证号计算）' }}
                  </div>
                </div>
              </el-form-item>
            </el-col>
            <el-col :span="12"
              ><el-form-item label="联系电话"><el-input v-model="form.phone" /></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="备用手机号"
                ><el-input v-model="form.phoneBackup" placeholder="家属/第二联系人" /></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="所属网格"
                ><el-select v-model="form.gridId" filterable clearable style="width: 100%"
                  ><el-option v-for="g in grids" :key="g.id" :label="g.name" :value="g.id" /></el-select></el-form-item
            ></el-col>
            <!--
              家庭下拉用 el-select-v2（虚拟滚动）而不是 el-select：
              /persons/meta/options 返回的是全量家庭（无分页），一个村几百户时
              el-select 会真的渲染几百个 el-option 节点，是弹窗卡顿的大头之一。
              v2 只渲染可视区的十几条，数据量再大也是常数开销。
            -->
            <el-col :span="12">
              <el-form-item label="所属家庭">
                <el-select-v2
                  v-model="form.familyId"
                  :options="familyOptions"
                  filterable
                  clearable
                  style="width: 100%"
                  placeholder="输入户号搜索"
                />
              </el-form-item>
            </el-col>
            <el-col :span="12"
              ><el-form-item label="与户主关系"
                ><el-select v-model="form.relation" clearable style="width: 100%"
                  ><el-option
                    v-for="o in RELATION_OPTIONS"
                    :key="o.value"
                    :label="o.label"
                    :value="o.value" /></el-select></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="所属村庄"><el-input v-model="form.village" /></el-form-item
            ></el-col>
            <el-col :span="24"
              ><el-form-item label="户籍地址"><el-input v-model="form.hukouAddress" /></el-form-item
            ></el-col>
            <el-col :span="24"
              ><el-form-item label="居住地址"><el-input v-model="form.liveAddress" /></el-form-item
            ></el-col>
            <!-- 建档时就能挂标签，不必先保存再回列表页逐个去「标签」里加 -->
            <el-col :span="24">
              <el-form-item label="人口标签">
                <el-select-v2
                  v-model="form.tagIds"
                  :options="personTagOptions"
                  multiple
                  filterable
                  clearable
                  collapse-tags
                  style="width: 100%"
                  placeholder="可多选；空表示不打标签"
                  @change="onFormTagsChange"
                />
                <div class="form-tip">
                  流动人口 =
                  户籍不在本村、暂住本村的人员；户籍人口与流动人口互斥，同时选择时保留户籍人口。人口归属随状态联动：迁出、死亡后自动停用，改回在册时自动恢复。
                </div>
              </el-form-item>
            </el-col>
            <el-col :span="24"
              ><el-form-item label="备注"><el-input v-model="form.remark" type="textarea" :rows="2" /></el-form-item
            ></el-col>
          </el-row>
        </el-form>
      </el-tab-pane>

      <el-tab-pane label="补贴与评估" name="subsidy" lazy>
        <el-form :model="form" label-width="100px">
          <el-row :gutter="16">
            <el-col :span="12"
              ><el-form-item label="银行账号"
                ><el-input v-model="form.bankAccount" placeholder="补贴发放到账账号" /></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="发放金额">
                <el-input-number
                  v-model="form.subsidyAmount"
                  :min="0"
                  :precision="2"
                  :step="50"
                  controls-position="right"
                  style="width: 100%"
                  placeholder="元/月"
                /> </el-form-item
            ></el-col>
            <el-col :span="24"
              ><el-form-item label="家庭情况描述">
                <el-input
                  v-model="form.familyCondition"
                  type="textarea"
                  :rows="4"
                  placeholder="家庭成员情况、收入来源、照护压力等"
                /> </el-form-item
            ></el-col>
            <el-col :span="24"
              ><el-form-item label="身体评估结果">
                <el-input
                  v-model="form.healthAssessment"
                  type="textarea"
                  :rows="4"
                  placeholder="健康状况、行动能力、就医需求等"
                /> </el-form-item
            ></el-col>
          </el-row>
          <el-alert
            type="info"
            :closable="false"
            show-icon
            title="发放金额为当前应发标准（元/月），用于重点人群筛查与补贴发放台账；如需逐次发放记录需另建发放台账。"
          />
        </el-form>
      </el-tab-pane>

      <el-tab-pane label="残疾信息" name="disability" lazy>
        <el-form :model="form" label-width="100px">
          <el-row :gutter="16">
            <el-col :span="12"
              ><el-form-item label="残疾类别">
                <el-select
                  v-model="form.disabilityType"
                  clearable
                  filterable
                  allow-create
                  placeholder="非残疾人可留空"
                  style="width: 100%"
                >
                  <el-option v-for="t in DISABILITY_TYPES" :key="t" :label="t" :value="t" />
                </el-select> </el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="残疾等级">
                <el-select v-model="form.disabilityLevel" clearable placeholder="一级最重" style="width: 100%">
                  <el-option v-for="l in DISABILITY_LEVELS" :key="l.value" :label="l.label" :value="l.value" />
                </el-select> </el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="残疾证号"
                ><el-input v-model="form.disabilityCard" placeholder="如 132101199001011234" /></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="监护人"
                ><el-input v-model="form.guardianName" placeholder="一级、二级必填" /></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="监护人手机"
                ><el-input v-model="form.guardianPhone" placeholder="监护人联系电话" /></el-form-item
            ></el-col>
            <el-col :span="12"
              ><el-form-item label="备注"><el-input v-model="form.disabilityRemark" /></el-form-item
            ></el-col>
          </el-row>
          <el-alert
            type="warning"
            :closable="false"
            show-icon
            title="残疾信息全部留空即视为「非残疾人」，保存时会清除该人员的残疾档案记录。"
          />
        </el-form>
      </el-tab-pane>

      <el-tab-pane label="退役与优抚" name="veteran" lazy>
        <el-form :model="form" label-width="110px">
          <el-row :gutter="16">
            <el-col :span="12">
              <el-form-item label="入伍时间">
                <el-date-picker
                  v-model="form.enlistDate"
                  type="month"
                  value-format="YYYY-MM"
                  format="YYYY-MM"
                  placeholder="精确到月，如 1975-01"
                  clearable
                  style="width: 100%"
                />
              </el-form-item>
            </el-col>
            <el-col :span="12">
              <el-form-item label="退伍时间">
                <el-date-picker
                  v-model="form.dischargeDate"
                  type="month"
                  value-format="YYYY-MM"
                  format="YYYY-MM"
                  placeholder="不得早于入伍时间"
                  clearable
                  style="width: 100%"
                />
              </el-form-item>
            </el-col>
            <el-col :span="12">
              <el-form-item label="系统内身份类别">
                <el-select
                  v-model="form.preferentialIdentity"
                  clearable
                  filterable
                  placeholder="优抚对象填写"
                  style="width: 100%"
                >
                  <el-option v-for="o in preferentialOptions" :key="o.value" :label="o.label" :value="o.value" />
                </el-select>
              </el-form-item>
            </el-col>
          </el-row>
          <el-alert
            type="info"
            :closable="false"
            show-icon
            title="退役军人填写入伍时间与退伍时间（精确到月，YYYY-MM）；优抚对象选择「系统内身份类别」。非退役军人/优抚对象可全部留空。"
          />
        </el-form>
      </el-tab-pane>
    </el-tabs>
    <template #footer>
      <div class="dialog-footer">
        <el-checkbox v-if="!isEdit" v-model="continuous" class="continuous">
          连续录入（保存后保留弹窗，重置为空白档案）
        </el-checkbox>
        <div class="footer-actions">
          <el-button @click="emit('update:modelValue', false)">取消</el-button>
          <el-button type="primary" :loading="saving" @click="saveForm">保存</el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { auditApi, personApi, qualityApi, tagApi } from '@/api';
import { RELATION_OPTIONS } from '@/utils/format';
import { DISABILITY_LEVELS, DISABILITY_TYPES } from '@/utils/disability';
import { PREFERENTIAL_OPTIONS } from '@/utils/preferential';
import { birthFromIdCard, genderFromIdCard, isValidIdCard, isValidPhone } from '@/utils/idcard';

/**
 * personId 为空 = 新增；有值 = 编辑该人员（打开时拉详情回填）。
 * 用 personId 而不是整行数据：列表行不含残疾档案与完整标签，
 * 编辑必须走 detail 接口，否则弹窗里会看到空白的补贴/残疾信息，误以为没建档。
 */
const props = defineProps<{
  modelValue: boolean;
  personId?: number | null;
}>();
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'saved'): void;
}>();

const isEdit = computed(() => !!props.personId);

const saving = ref(false);
/** 连续录入：村里常一口气录十几个人，保存后不关窗、重置为空白档案，省掉反复点新增 */
const continuous = ref(true);
const nameInputRef = ref<any>(null);
const idCardInputRef = ref<any>(null);
/** 打开弹窗到详情回填完成之间的占位：编辑模式要等一次 detail 请求 */
const loadingForm = ref(false);
const formTab = ref('basic');

const grids = ref<any[]>([]);
const families = ref<any[]>([]);
const commonTags = ref<any[]>([]);

/**
 * 优抚对象「系统内身份类别」选项：优先取系统字典 preferential_identity（可在系统设置里维护），
 * 字典接口失败或为空时退回内置清单，保证表单始终可填。
 */
const preferentialOptions = ref<{ label: string; value: string }[]>([...PREFERENTIAL_OPTIONS]);
/** 选项只拉一次：网格/家庭/标签在会话内变化极少，反复拉会让每次开弹窗都等一轮网络 */
let optionsLoaded = false;

/** 表单初始值：新增与重置共用，避免两处漏改字段 */
const emptyForm = () => ({
  id: null,
  name: '',
  formerName: '',
  gender: 'MALE',
  birthDate: '',
  idCard: '',
  phone: '',
  phoneBackup: '',
  gridId: null,
  familyId: null,
  relation: '',
  village: '',
  hukouAddress: '',
  liveAddress: '',
  remark: '',
  // 建档/编辑时一并维护的标签 id 列表（后端写入 person_tag）
  tagIds: [] as number[],
  // 补贴与评估（V008）
  bankAccount: '',
  subsidyAmount: undefined as number | undefined,
  familyCondition: '',
  healthAssessment: '',
  // 退役军人与优抚对象（V036）：入伍/退伍时间精确到月 YYYY-MM，身份类别取字典码
  enlistDate: '',
  dischargeDate: '',
  preferentialIdentity: '',
  // 残疾档案（V008）：全部为空表示非残疾人，保存时后端会清除档案
  disabilityType: '',
  disabilityLevel: '',
  disabilityCard: '',
  guardianName: '',
  guardianPhone: '',
  disabilityRemark: '',
  /**
   * 乐观锁版本号（V022）：编辑时从详情接口带回来，保存时原样提交。
   * 后端比对不一致会返回 409——说明打开表单之后有人改过这份档案，
   * 直接覆盖会把对方的改动静默抹掉。新增时没有版本号，传 undefined。
   */
  rowVersion: undefined as number | undefined,
});
const form = reactive<any>(emptyForm());

/**
 * 身份证号派生出的出生日期（年龄口径以身份证为准，与后端规则一致）。
 * 有值 = 该身份证能解析出合法出生日期，此时出生日期不可手改，且会即时覆盖表单值；
 * 无身份证 / 号码日期不合法时为空，可手动填写。
 */
const idCardBirth = ref<string | null>(null);

watch(() => form.idCard, (val: string) => {
  const birth = birthFromIdCard(val || '');
  idCardBirth.value = birth;
  if (birth) form.birthDate = birth;
  const g = genderFromIdCard(val || '');
  if (g) form.gender = g;
});

const personTags = computed(() => commonTags.value.filter((t: any) => t.object_type === 'PERSON' && t.enabled === 1));

/** el-select-v2 的选项格式：{ label, value }。家庭全量返回，靠虚拟滚动扛住数量 */
const familyOptions = computed(() => families.value.map((f: any) => ({ label: f.family_no, value: f.id })));
const personTagOptions = computed(() =>
  personTags.value.map((t: any) => ({ label: t.name, value: t.id, code: t.code }))
);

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

function onFormTagsChange(val: number[]) {
  const { kept, removed } = applyTagExclusivity(val || []);
  if (removed.length) {
    ElMessage.warning(`标签互斥：已自动取消「${tagNamesOf(removed)}」`);
  }
  form.tagIds = kept;
}

async function loadOptions() {
  if (optionsLoaded) return;
  const [opts, tags] = await Promise.all([
    personApi.options(),
    tagApi.definitions({ pageSize: 200, objectType: 'PERSON' }),
  ]);
  grids.value = opts.data.grids;
  families.value = opts.data.families;
  commonTags.value = tags.data.list;
  // 字典加载失败不阻断表单：保留内置清单
  auditApi
    .dicts('preferential_identity')
    .then((r: any) => {
      const list = (r?.data || []).map((d: any) => ({ label: d.dict_label, value: d.dict_value }));
      if (list.length) preferentialOptions.value = list;
    })
    .catch(() => {});
  optionsLoaded = true;
}

/** 打开弹窗：先按模式重置表单，编辑模式再拉详情回填 */
async function onOpen() {
  Object.assign(form, emptyForm());
  idCardBirth.value = null;
  formTab.value = 'basic';

  try {
    await loadOptions();
  } catch {
    ElMessage.error('表单选项加载失败，请重试');
    return;
  }

  if (!props.personId) return;
  try {
    const d = await personApi.detail(props.personId);
    const p: any = d.data || {};
    Object.assign(form, {
      id: p.id,
      name: p.name,
      formerName: p.formerName || '',
      gender: p.gender,
      birthDate: p.birthDate || '',
      idCard: p.idCard || '',
      phone: p.phone || '',
      phoneBackup: p.phoneBackup || '',
      gridId: p.gridId,
      familyId: p.familyId,
      relation: p.relation,
      village: p.village || '',
      hukouAddress: p.hukouAddress || '',
      liveAddress: p.liveAddress || '',
      remark: p.remark || '',
      // 详情里的标签回填到多选：列表行不带 tags，这里用的是 detail 接口的结果
      tagIds: (p.tags || []).map((t: any) => t.id).filter((id: any) => typeof id === 'number'),
      bankAccount: p.bankAccount || '',
      subsidyAmount: p.subsidyAmount ?? undefined,
      familyCondition: p.familyCondition || '',
      healthAssessment: p.healthAssessment || '',
      enlistDate: p.enlistDate || '',
      dischargeDate: p.dischargeDate || '',
      preferentialIdentity: p.preferentialIdentity || '',
      disabilityType: p.disability?.type || '',
      disabilityLevel: p.disability?.level || '',
      disabilityCard: p.disability?.card || '',
      guardianName: p.disability?.guardianName || '',
      guardianPhone: p.disability?.guardianPhone || '',
      disabilityRemark: p.disability?.remark || '',
      // 打开表单这一刻的版本号，保存时带回给后端做并发校验
      rowVersion: p.rowVersion,
    });
  } catch {
    ElMessage.error('人员详情加载失败，请重试');
  }
}

function focusIdCard(): void {
  idCardInputRef.value?.focus?.();
}

/**
 * 提交前校验。
 *
 * 为什么不写成 el-form 的 rules：三块页签各是一个 el-form，rules 分散三处容易漏；
 * 而且「出生日期不能晚于今天」这类跨字段规则用 rules 写比直接比字符串更绕。
 * 校验全部前置在这里，保证任何一次保存走的都是同一套规则。
 */
function validateForm(): string | null {
  if (!String(form.name || '').trim()) return '请填写姓名';

  const idCard = String(form.idCard || '').trim().toUpperCase();
  if (idCard && !isValidIdCard(idCard)) {
    return idCard.length === 18 || idCard.length === 15
      ? '身份证号校验位不对，请核对是否抄错一位'
      : '身份证号应为 18 位（老号 15 位）';
  }

  const phones: Array<[unknown, string]> = [
    [form.phone, '联系电话'],
    [form.phoneBackup, '备用手机号'],
    [form.guardianPhone, '监护人手机'],
  ];
  for (const [value, label] of phones) {
    const v = String(value || '').trim();
    if (v && !isValidPhone(v)) return `${label}格式不正确（应为 11 位手机号）`;
  }

  const birthDate = String(form.birthDate || '').trim();
  if (birthDate) {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate()
    ).padStart(2, '0')}`;
    // 日期都是 YYYY-MM-DD 定长串，直接比字符串就是比日期
    if (birthDate > today) return '出生日期不能晚于今天';
  }

  // 入伍/退伍时间都是 YYYY-MM 定长串，直接比字符串即比年月
  const enlist = String(form.enlistDate || '').trim();
  const discharge = String(form.dischargeDate || '').trim();
  if (enlist && !/^\d{4}-\d{2}$/.test(enlist)) return '入伍时间格式应为 YYYY-MM';
  if (discharge && !/^\d{4}-\d{2}$/.test(discharge)) return '退伍时间格式应为 YYYY-MM';
  if (enlist && discharge && enlist > discharge) return '退伍时间不能早于入伍时间';

  return null;
}

/**
 * 保存前查重。
 *
 * 只提醒不拦截：村里同名同姓、双胞胎都真实存在，硬拦会把真数据挡在门外；
 * 但「同名 + 同生日 / 同家庭」几乎都是同一个人录了两遍，值得让录入的人看一眼。
 */
async function confirmNoDuplicate(): Promise<boolean> {
  const name = String(form.name || '').trim();
  if (!name) return true;
  try {
    const res = await qualityApi.duplicates({
      name,
      birthDate: form.birthDate || null,
      familyId: form.familyId || null,
    });
    const list: any[] = (res.data as any)?.list || [];
    if (!list.length) return true;
    const detail = list
      .slice(0, 5)
      .map((p) => `${p.name}｜${p.birthDate || '生日不详'}｜${p.village || '村庄不详'}｜${p.reason}`)
      .join('\n');
    return await ElMessageBox.confirm(
      `已有 ${list.length} 个疑似重复的人员：\n\n${detail}\n\n确认这是另一个人，继续保存吗？`,
      '疑似重复',
      { type: 'warning', confirmButtonText: '继续保存', cancelButtonText: '返回修改' }
    )
      .then(() => true)
      .catch(() => false);
  } catch {
    // 查重只是辅助：接口异常不该阻断建档
    return true;
  }
}

/**
 * 连续录入时重置为「空白档案」。
 *
 * 之前只清姓名/身份证号等 8 个字段，标签、银行账户、补贴金额、家庭情况、
 * 健康评估与残疾档案会被下一位静默继承——连续录入的是不同的人，
 * 带着上一位的档案继续录极易造出脏数据。现在整个 form 直接恢复到
 * emptyForm() 初始值；连续录入只在新增模式下出现，rowVersion 恢复为
 * undefined 与打开新增时一致，编辑模式（detail 回填）不受影响。
 */
function resetForNext(): void {
  Object.assign(form, emptyForm());
  formTab.value = 'basic';
  nextTick(() => nameInputRef.value?.focus?.());
}

async function saveForm() {
  const invalid = validateForm();
  if (invalid) {
    ElMessage.warning(invalid);
    formTab.value = 'basic';
    return;
  }
  saving.value = true;
  try {
    // 残疾信息作为嵌套对象提交；全空时后端按「非残疾人」处理并清除档案。
    // 等级未选时是空串——后端 z.enum 不接受 ''，必须转 null（语义：未填）
    const payload = {
      ...form,
      subsidyAmount: form.subsidyAmount ?? null,
      enlistDate: form.enlistDate || null,
      dischargeDate: form.dischargeDate || null,
      preferentialIdentity: form.preferentialIdentity || null,
      disability: {
        disabilityType: form.disabilityType || null,
        disabilityLevel: form.disabilityLevel || null,
        disabilityCard: form.disabilityCard || null,
        guardianName: form.guardianName || null,
        guardianPhone: form.guardianPhone || null,
        remark: form.disabilityRemark || null,
      },
    };
    if (props.personId) {
      await personApi.update(props.personId, payload);
      ElMessage.success('保存成功');
      emit('update:modelValue', false);
      emit('saved');
      return;
    }
    if (!(await confirmNoDuplicate())) return;
    const res: any = await personApi.create(payload);
    // 未填身份证号时后端不建正式档案，把这个人转入「待核查」待补录
    if (res?.data?.pending) {
      ElMessage.warning('未填写身份证号，已转入待核查人员；补录身份证后可确认入库');
    } else {
      ElMessage.success('保存成功');
    }
    emit('saved');
    if (continuous.value) {
      resetForNext();
      ElMessage.info('已保存，可继续录入下一位');
    } else {
      emit('update:modelValue', false);
    }
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped>
.form-tip {
  font-size: 12px;
  color: var(--color-text-secondary, #909399);
  line-height: 1.5;
  margin-top: 4px;
}
.hint {
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
  line-height: 1.5;
}
.dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.continuous {
  font-size: var(--font-size-sm, 13px);
  color: var(--color-text-secondary, #909399);
}
.footer-actions {
  display: flex;
  gap: 8px;
  margin-left: auto;
}
</style>
