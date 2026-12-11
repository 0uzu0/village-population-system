<template>
  <div class="page">
    <div class="vp-page-header">
      <div>
        <h2 class="vp-page-title">Excel 导入导出</h2>
        <div class="vp-page-subtitle">批量数据处理 · 校验、预览、错误行下载、任务记录</div>
      </div>
    </div>

    <div class="vp-container">
      <el-tabs v-model="activeTab">
        <!-- 导入 -->
        <el-tab-pane label="数据导入" name="import">
          <div class="import-box">
            <div class="steps">
              <el-steps :active="1" align-center>
                <el-step title="下载模板" description="按标准模板填写数据" />
                <el-step title="上传校验" description="自动校验身份证/网格/家庭" />
                <el-step title="导入结果" description="查看成功失败与错误行" />
              </el-steps>
            </div>
            <div class="import-actions">
              <el-button v-if="auth.hasPermission('excel:import')" @click="downloadTemplate">
                <el-icon><Download /></el-icon>下载导入模板
              </el-button>
              <el-upload
                v-if="auth.hasPermission('excel:import')"
                :show-file-list="false"
                :before-upload="beforeUpload"
                :http-request="doImport"
                accept=".xlsx,.xls"
              >
                <el-button type="primary"><el-icon><Upload /></el-icon>上传并导入</el-button>
              </el-upload>
            </div>
            <el-alert type="info" :closable="false" style="margin-top: 16px">
              <div class="rule-list">
                <div>1. 模板共 14 列，依次为：姓名、性别、出生日期、身份证号、手机号、户籍地址、实际居住地址、所属村庄、网格编号、家庭编号、与户主关系、备用手机号、户籍归属、人员状态（只有姓名、性别、身份证号必填，其余可留空）。</div>
                <div>2. 身份证号自动校验并查重；已存在的档案不会被覆盖；网格/家庭编号须先在系统中建好。</div>
                <div>3. <b>身份证号为空或非法的行不会进入正式档案</b>，会转入「待核查人员」列表，补录确认后再入库。</div>
                <div>4. 同一批次号禁止重复提交。</div>
              </div>
            </el-alert>
          </div>

          <ImportTaskTable :tasks="tasks" :loading="loading" @refresh="loadTasks" />
        </el-tab-pane>

        <!-- 重点人群导入：名单打标签 + 专项台账（残疾人/特困/低保）合并为一个入口 -->
        <el-tab-pane label="重点人群导入" name="keygroup">
          <el-radio-group v-model="kgMode" class="mode-switch">
            <el-radio-button value="list">名单打标签</el-radio-button>
            <el-radio-button value="special">专项台账</el-radio-button>
          </el-radio-group>

          <!-- 模式一：名单打标签（原有逻辑） -->
          <template v-if="kgMode === 'list'">
            <div class="import-box">
              <div class="steps">
                <el-steps :active="1" align-center>
                  <el-step title="下载名单模板" description="5 列：姓名/身份证号/人员类别/依据/生效日期" />
                  <el-step title="匹配人员" description="按身份证号定位已有档案" />
                  <el-step title="批量打标签" description="党员、退役、优抚、低保、特困、残疾等" />
                </el-steps>
              </div>

              <div class="kg-config">
                <div class="kg-field">
                  <span class="kg-label">默认类别</span>
                  <el-select v-model="kgForm.defaultCode" placeholder="整张表都是同一类别时可在此指定" clearable filterable style="width: 200px">
                    <el-option v-for="t in kgTypes" :key="t.code" :label="t.label" :value="t.code" />
                  </el-select>
                </div>
                <div class="kg-field">
                  <span class="kg-label">生效方式</span>
                  <el-radio-group v-model="kgForm.applyMode">
                    <el-radio value="ACTIVE">直接生效</el-radio>
                    <el-radio value="AUDIT">待审核</el-radio>
                  </el-radio-group>
                </div>
              </div>

              <div class="import-actions">
                <el-button v-if="auth.hasPermission('excel:import')" @click="downloadKeyGroupTemplate">
                  <el-icon><Download /></el-icon>下载名单模板
                </el-button>
                <el-upload
                  v-if="auth.hasPermission('excel:import')"
                  :show-file-list="false"
                  :before-upload="beforeUpload"
                  :http-request="doImportKeyGroup"
                  accept=".xlsx,.xls"
                >
                  <el-button type="primary"><el-icon><Upload /></el-icon>上传并打标签</el-button>
                </el-upload>
              </div>

              <el-alert type="info" :closable="false" style="margin-top: 16px">
                <div class="rule-list">
                  <div>1. 模板共 5 列：<b>姓名、身份证号、人员类别、依据/备注、生效日期</b>（后两列可留空）。</div>
                  <div>2. 人员类别可写：{{ kgTypeText }}；也可直接写标签编码（如 VETERAN）。多个类别用逗号分隔。</div>
                  <div>3. 在「人口标签」里<b>新增的标签会自动生效</b>，按标签名称或编码填写即可，无需修改模板。</div>
                  <div>4. <b>本导入不新建人员</b>，只按身份证号匹配已有档案并打标签；未匹配到的行会报错并可下载错误行。</div>
                  <div>5. 身份证号留空时按姓名匹配，姓名在系统中不唯一会要求补填身份证号，避免张冠李戴。</div>
                  <div>6. 已存在的标签自动跳过，不会重复关联；标为「需要审核」的标签默认直接生效，可改为「待审核」。</div>
                </div>
              </el-alert>

              <div v-if="kgResult" class="kg-result">
                <div class="kg-result-title">
                  最近一次名单导入结果
                  <el-tag size="small" :type="kgTagType(kgResult.status)">{{ kgStatusText(kgResult.status) }}</el-tag>
                </div>
                <div class="kg-stats">
                  <div class="kgs-item"><span class="num">{{ kgResult.total }}</span><span class="lbl">名单行数</span></div>
                  <div class="kgs-item"><span class="num">{{ kgResult.matched }}</span><span class="lbl">匹配到人员</span></div>
                  <div class="kgs-item is-ok"><span class="num">{{ kgResult.tagged }}</span><span class="lbl">新增标签</span></div>
                  <div class="kgs-item"><span class="num">{{ kgResult.skipped }}</span><span class="lbl">已存在跳过</span></div>
                  <div class="kgs-item is-bad"><span class="num">{{ kgResult.fail }}</span><span class="lbl">未匹配/失败</span></div>
                </div>
                <div class="kg-result-ops">
                  <el-button v-if="kgResult.fail" link type="primary" size="small" @click="downloadErrors({ id: kgResult.taskId })">下载错误行</el-button>
                  <el-button link type="primary" size="small" @click="$router.push('/persons')">查看人员档案</el-button>
                  <el-button link type="primary" size="small" @click="$router.push('/key-groups')">查看重点人群</el-button>
                </div>
              </div>
            </div>
          </template>

          <!-- 模式二：专项台账（残疾人 / 特困供养 / 低保） -->
          <template v-else>
            <div class="import-box">
              <div class="steps">
                <el-steps :active="1" align-center>
                  <el-step title="选择台账类型" description="残疾人 / 特困供养 / 低保" />
                  <el-step title="下载模板" description="列与人员详情页字段一致" />
                  <el-step title="匹配并更新" description="按身份证号定位档案并写入台账" />
                </el-steps>
              </div>

              <div class="kg-config">
                <div class="kg-field">
                  <span class="kg-label">台账类型</span>
                  <el-select v-model="spForm.type" style="width: 200px" @change="onSpecialTypeChange">
                    <el-option v-for="t in specialTypes" :key="t.type" :label="t.label" :value="t.type" />
                  </el-select>
                </div>
              </div>

              <!-- 当前类型的列说明：与人员详情页字段一一对应 -->
              <div v-if="currentSpecial" class="sp-cols">
                <div class="sp-cols-title">模板列（与人员详情页{{ currentSpecial.type === 'disability' ? '「残疾信息」' : '「补贴发放与走访评估」' }}区块一致）</div>
                <div class="sp-col-tags">
                  <el-tag v-for="(c, i) in currentSpecial.columns" :key="c" size="small" :type="i < 2 ? 'info' : 'primary'" effect="light">
                    {{ c }}
                  </el-tag>
                </div>
              </div>

              <div class="import-actions">
                <el-button v-if="auth.hasPermission('excel:import')" :disabled="!spForm.type" @click="downloadSpecialTemplate">
                  <el-icon><Download /></el-icon>下载{{ currentSpecial?.label || '台账' }}模板
                </el-button>
                <el-upload
                  v-if="auth.hasPermission('excel:import')"
                  :show-file-list="false"
                  :before-upload="beforeUpload"
                  :http-request="doImportSpecial"
                  accept=".xlsx,.xls"
                  :disabled="!spForm.type"
                >
                  <el-button type="primary" :disabled="!spForm.type"><el-icon><Upload /></el-icon>上传并更新台账</el-button>
                </el-upload>
              </div>

              <el-alert type="info" :closable="false" style="margin-top: 16px">
                <div class="rule-list">
                  <div v-for="(n, i) in currentSpecial?.notes || []" :key="i">{{ i + 1 }}. {{ n }}</div>
                  <div>共 {{ currentSpecial?.columns.length || 0 }} 列，<b>姓名、身份证号必填</b>，其余列可留空。</div>
                </div>
              </el-alert>

              <div v-if="spResult" class="kg-result">
                <div class="kg-result-title">
                  最近一次{{ currentSpecial?.label || '台账' }}导入结果
                  <el-tag size="small" :type="kgTagType(spResult.status)">{{ kgStatusText(spResult.status) }}</el-tag>
                </div>
                <div class="kg-stats">
                  <div class="kgs-item"><span class="num">{{ spResult.total }}</span><span class="lbl">表格行数</span></div>
                  <div class="kgs-item"><span class="num">{{ spResult.matched }}</span><span class="lbl">匹配到人员</span></div>
                  <div class="kgs-item is-ok"><span class="num">{{ spResult.updated }}</span><span class="lbl">更新档案</span></div>
                  <div class="kgs-item" v-if="spResult.disabilityUpserts > 0">
<span class="num">{{ spResult.disabilityUpserts }}</span><span class="lbl">残疾档案</span>
                  </div>
                  <div class="kgs-item is-ok"><span class="num">{{ spResult.tagged }}</span><span class="lbl">新增标签</span></div>
                  <div class="kgs-item"><span class="num">{{ spResult.skipped }}</span><span class="lbl">已存在跳过</span></div>
                  <div class="kgs-item is-bad"><span class="num">{{ spResult.fail }}</span><span class="lbl">失败行</span></div>
                </div>
                <div class="kg-result-ops">
                  <el-button v-if="spResult.fail" link type="primary" size="small" @click="downloadErrors({ id: spResult.taskId })">下载错误行</el-button>
                  <el-button link type="primary" size="small" @click="$router.push('/persons')">查看人员档案</el-button>
                  <el-button link type="primary" size="small" @click="$router.push('/key-groups')">查看重点人群</el-button>
                </div>
              </div>
            </div>
          </template>

          <!-- 两类任务合并为一张记录表，用「类型」列区分（后端按 task_type 分别取后合并） -->
          <ImportTaskTable
            title="重点人群导入任务记录"
            :tasks="kgAllTasks" :loading="kgLoading" :show-type="true"
            empty-text="暂无重点人群导入任务"
            @refresh="loadKgTasks"
          />
        </el-tab-pane>


        <!-- 更新导入：按身份证号匹配已有档案，只改白名单里的 6 个字段（手机号/地址/村庄/网格） -->
        <el-tab-pane label="更新导入" name="update">
          <div class="import-box">
            <div class="steps">
              <el-steps :active="updStepActive" align-center>
                <el-step title="上传名单" description="按身份证号匹配已有档案" />
                <el-step title="预检差异" description="看清改谁、改哪一格" />
                <el-step title="确认更新" description="写入变更记录，30 天内可撤销" />
              </el-steps>
            </div>

            <!-- 第 1 步：上传。预检不写库，所以可以反复换文件重来 -->
            <div class="import-actions">
              <el-button v-if="auth.hasPermission('excel:import')" @click="downloadUpdateTemplate">
                <el-icon><Download /></el-icon>下载模板
              </el-button>
              <el-upload
                v-if="auth.hasPermission('excel:import')"
                :show-file-list="false"
                :before-upload="beforeUpload"
                :http-request="doPreviewUpdate"
                accept=".xlsx,.xls"
                :disabled="previewing"
              >
                <el-button type="primary" :loading="previewing">
                  <el-icon><Upload /></el-icon>开始预检
                </el-button>
              </el-upload>
              <span v-if="previewData" class="upd-file-hint">
                当前预检：{{ previewData.fileName }}（{{ fmtNum(previewData.total) }} 行，批次 {{ previewData.batchNo }}）
              </span>
            </div>

            <el-alert type="info" :closable="false" style="margin-top: 16px">
              <div class="rule-list">
                <div>1. 模板是「更新导入」专用的 9 列版（姓名、身份证号、性别 + 6 个可更新字段）；「数据导入」那份 14 列模板也照样能读，多出来的列会被忽略。</div>
                <div>2. 只改下面勾选的那几个字段；姓名、身份证号、家庭编号等关键信息不在这里改——改了就再也对不上人。</div>
                <div>3. <b>系统里没有的人不会在这里新增</b>，预检会把它们单独列出来，请改用「数据导入」新增。</div>
                <div>4. 预检只算差异、不写库；点「确认更新」才落库，并写入变更记录，30 天内可在下方批次列表里撤销。</div>
                <div>5. 有冲突/跳过的行不用在网页上照着手改：点「导出预检结果」，Excel 里带「判定」「原因」两列，改完整份重新上传即可。</div>
              </div>
            </el-alert>

            <!-- 第 2 步：预检结果 -->
            <template v-if="previewData">
              <div class="upd-cards">
                <div class="upd-card is-update">
                  <span class="num">{{ fmtNum(previewData.counts.update) }}</span><span class="lbl">将更新</span>
                </div>
                <div class="upd-card">
                  <span class="num">{{ fmtNum(previewData.counts.same) }}</span><span class="lbl">与库一致</span>
                </div>
                <div class="upd-card is-warn">
                  <span class="num">{{ fmtNum(previewData.counts.conflict) }}</span><span class="lbl">有冲突</span>
                </div>
                <div class="upd-card is-bad">
                  <span class="num">{{ fmtNum(previewData.counts.skipped) }}</span><span class="lbl">跳过</span>
                </div>
                <div class="upd-card is-muted">
                  <span class="num">{{ fmtNum(previewData.counts.newPerson) }}</span><span class="lbl">未在系统中</span>
                </div>
              </div>

              <el-radio-group v-model="updRowGroup" class="upd-group-switch">
                <el-radio-button value="update">将更新</el-radio-button>
                <el-radio-button value="conflict">有冲突</el-radio-button>
                <el-radio-button value="skipped">跳过</el-radio-button>
                <el-radio-button value="newPerson">未在系统中</el-radio-button>
              </el-radio-group>

              <!-- 冲突/跳过几百条时网页上看不完也改不完：导成 Excel 改完整份回传 -->
              <div class="upd-export-bar">
                <el-button size="small" :loading="exportingBatchId === previewData.batchId" @click="exportBatch(previewData)">
                  <el-icon><Download /></el-icon>导出预检结果（Excel）
                </el-button>
                <span class="upd-file-hint">含「行号 / 判定 / 原因」三列，重新上传时自动忽略；改完整份再预检即可</span>
              </div>

              <!-- 将更新：把 changes 逐格摊开成「字段：旧 → 新」，ignored 单独灰字说明为什么不改 -->
              <el-table v-if="updRowGroup === 'update'" :data="previewData.updateRows" size="small" max-height="460">
                <el-table-column prop="rowNo" label="行号" width="72" />
                <el-table-column prop="name" label="姓名" width="100" />
                <el-table-column prop="idCard" label="身份证号" width="180" />
                <el-table-column label="差异（旧 → 新）" min-width="360">
                  <template #default="{ row }">
                    <div v-for="c in row.changes" :key="c.field" class="upd-diff">
                      <span class="upd-diff-label">{{ c.label }}</span>
                      <span class="upd-diff-old">{{ c.oldValue || '（空）' }}</span>
                      <span class="upd-diff-arrow">→</span>
                      <span class="upd-diff-new">{{ c.newValue || '（空）' }}</span>
                    </div>
                    <div v-for="g in row.ignored" :key="'ig-' + g.field" class="upd-diff is-ignored">
                      不更新（需到对应模块改）：{{ g.label }}：{{ g.oldValue || '（空）' }} → {{ g.newValue || '（空）' }}
                    </div>
                  </template>
                </el-table-column>
                <template #empty><el-empty description="没有可更新的行" :image-size="60" /></template>
              </el-table>

              <!-- 冲突 / 跳过 / 未在系统中：只有原因，没有差异可看 -->
              <el-table v-else :data="updRowsOfGroup" size="small" max-height="460">
                <el-table-column prop="rowNo" label="行号" width="72" />
                <el-table-column prop="name" label="姓名" width="120" />
                <el-table-column prop="idCard" label="身份证号" width="200" />
                <el-table-column label="原因" min-width="320">
                  <template #default="{ row }">
                    <span v-if="updRowGroup === 'newPerson'" class="upd-muted">
                      系统里没有这个身份证号，本导入不新增人员，请用「数据导入」录入
                    </span>
                    <span v-else>{{ row.reason }}</span>
                  </template>
                </el-table-column>
                <template #empty><el-empty description="这一类没有数据" :image-size="60" /></template>
              </el-table>

              <div v-if="updGroupTruncated" class="upd-truncated">
                只显示前 500 行，实际共 {{ fmtNum(updGroupCount) }} 条（上方数字是完整数量，执行时按整批处理）。
              </div>

              <!-- 字段勾选：白名单之外的列即使表里有值也不会写库 -->
              <div class="upd-fields">
                <div class="upd-fields-title">这次要更新哪些字段</div>
                <el-checkbox-group v-model="updForm.fields">
                  <el-checkbox v-for="f in UPDATE_FIELD_LIST" :key="f.key" :value="f.key">{{ f.label }}</el-checkbox>
                </el-checkbox-group>
                <div v-if="!updForm.fields.length" class="upd-hint is-bad">至少要选一个要更新的字段</div>
                <div v-else class="upd-hint">没勾的字段即使表里有新值也不会写库。</div>
                <el-input
                  v-model="updForm.reason"
                  maxlength="100"
                  show-word-limit
                  placeholder="本次更新的原因（可选，会记进变更记录，例如：2026 年低保复核后更新联系电话）"
                  style="max-width: 560px; margin-top: 10px"
                />
              </div>

              <div class="upd-apply">
                <el-button
                  v-if="auth.hasPermission('excel:import')"
                  type="primary"
                  :loading="applying"
                  :disabled="!updForm.fields.length || !!applyResult"
                  @click="doApplyUpdate"
                >
                  {{ applyResult ? '本批次已执行' : `确认更新 ${fmtNum(previewData.counts.update)} 条` }}
                </el-button>
                <span class="upd-hint">更新会直接覆盖库里现有的值，请先核对上面的差异。</span>
              </div>

              <!-- 执行结果 -->
              <div v-if="applyResult" class="upd-result">
                <div class="upd-result-title">
                  本次更新结果
                  <el-tag size="small" type="success">已写入变更记录</el-tag>
                </div>
                <div class="upd-stats">
                  <div class="upd-stat"><span class="num is-ok">{{ fmtNum(applyResult.updated) }}</span><span class="lbl">更新成功</span></div>
                  <div class="upd-stat"><span class="num">{{ fmtNum(applyResult.lockSkipped) }}</span><span class="lbl">预检后被改过，跳过</span></div>
                  <div class="upd-stat"><span class="num is-bad">{{ fmtNum(applyResult.failed.length) }}</span><span class="lbl">失败</span></div>
                </div>
                <el-table v-if="applyResult.failed.length" :data="applyResult.failed" size="small" max-height="240">
                  <el-table-column prop="name" label="姓名" width="120" />
                  <el-table-column prop="reason" label="失败原因" min-width="320" />
                </el-table>
                <div class="upd-hint">
                  撤销请在下方批次列表里找这一批（批次 {{ previewData.batchNo }}）。
                </div>
              </div>
            </template>
          </div>

          <!-- 第 3 步：批次历史（常驻，不单独占一步） -->
          <div class="card-title" style="margin-top: 24px">更新导入批次记录</div>
          <el-table :data="updBatches" v-loading="updBatchesLoading" size="small">
            <el-table-column prop="batchNo" label="批次号" min-width="150" show-overflow-tooltip />
            <el-table-column prop="fileName" label="文件名" min-width="180" show-overflow-tooltip />
            <el-table-column prop="totalRows" label="总行数" width="90">
              <template #default="{ row }">{{ fmtNum(row.totalRows) }}</template>
            </el-table-column>
            <el-table-column label="将更新/一致/冲突/跳过" width="180">
              <template #default="{ row }">
                {{ fmtNum(row.updateCount) }} / {{ fmtNum(row.sameCount) }} / {{ fmtNum(row.conflictCount) }} / {{ fmtNum(row.skippedCount) }}
              </template>
            </el-table-column>
            <el-table-column label="实际更新" width="110">
              <template #default="{ row }">
                <span>{{ fmtNum(row.updatedCount) }}</span>
                <div v-if="row.lockSkipped" class="upd-muted">另 {{ fmtNum(row.lockSkipped) }} 条跳过</div>
              </template>
            </el-table-column>
            <el-table-column label="状态" width="100">
              <template #default="{ row }">
                <el-tag size="small" :type="updStatusTag(row.status)">{{ updStatusLabel(row.status) }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="operatorName" label="操作人" width="100" />
            <el-table-column prop="createdAt" label="预检时间" width="170" />
            <el-table-column label="操作" width="200" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" size="small" :loading="exportingBatchId === row.id" @click="exportBatch(row)">
                  导出结果
                </el-button>
                <el-button
                  v-if="canUndoUpdate(row)"
                  link
                  type="warning"
                  size="small"
                  :loading="undoingId === row.id"
                  @click="undoUpdateBatch(row)"
                >
                  撤销
                </el-button>
                <span v-else-if="row.status === 'APPLIED'" class="upd-muted">已过 30 天撤销期</span>
                <span v-else class="upd-muted">—</span>
              </template>
            </el-table-column>
            <template #empty><el-empty description="暂无更新导入批次" :image-size="60" /></template>
          </el-table>
          <div v-if="updBatchPage.total > updBatchPage.pageSize" class="upd-pager">
            <el-pagination
              v-model:current-page="updBatchPage.page"
              :page-size="updBatchPage.pageSize"
              :total="updBatchPage.total"
              layout="total, prev, pager, next"
              @current-change="loadUpdateBatches"
            />
          </div>
        </el-tab-pane>

        <!-- 导出 -->
        <el-tab-pane label="数据导出" name="export">
          <div class="export-box">
            <div class="card-title">导出配置</div>
            <el-form label-width="110px">
              <el-form-item label="人口标签">
                <el-select
                  v-model="exportForm.tagIds"
                  multiple
                  filterable
                  clearable
                  collapse-tags
                  collapse-tags-tooltip
                  placeholder="不选则导出全部人员"
                  style="width: 100%"
                >
                  <el-option v-for="t in personTags" :key="t.id" :label="t.name" :value="t.id" />
                </el-select>
                <div class="hint">只导出带有这些标签的人员；不选标签则导出全部</div>
              </el-form-item>
              <el-form-item v-if="exportForm.tagIds.length > 1" label="标签匹配">
                <el-radio-group v-model="exportForm.tagMode">
                  <el-radio value="ANY">命中任一标签</el-radio>
                  <el-radio value="ALL">同时具备全部标签</el-radio>
                </el-radio-group>
              </el-form-item>
              <el-form-item label="数据范围">
                <el-checkbox v-model="exportForm.activeOnly">只导出在册人员</el-checkbox>
                <div class="hint">取消勾选可导出含已迁出、已死亡的历史档案</div>
              </el-form-item>
              <el-form-item label="导出字段">
                <el-checkbox-group v-model="exportForm.fields">
                  <el-checkbox v-for="f in exportFields" :key="f.key" :value="f.key">{{ f.label }}</el-checkbox>
                </el-checkbox-group>
              </el-form-item>
            </el-form>
            <el-button v-if="auth.hasPermission('excel:export')" type="primary" :loading="exporting" @click="doExport">
              <el-icon><Download /></el-icon>生成导出文件
            </el-button>
          </div>

          <div class="card-title" style="margin-top: 24px">导出任务记录</div>
          <el-table :data="exportTasks" v-loading="exportLoading">
            <el-table-column prop="name" label="任务名称" />
            <el-table-column prop="status" label="状态" width="100">
              <template #default="{ row }"><el-tag size="small" :type="statusTag(row.status)">{{ statusLabel(row.status) }}</el-tag></template>
            </el-table-column>
            <el-table-column prop="operator_name" label="操作人" width="100" />
            <el-table-column prop="created_at" label="时间" width="160" />
            <el-table-column label="操作" width="120">
              <template #default="{ row }">
                <el-button v-if="row.status === 'SUCCESS'" link type="primary" size="small" @click="downloadExport(row)">下载</el-button>
              </template>
            </el-table-column>
          </el-table>
          <el-empty v-if="!exportTasks.length && !exportLoading" description="暂无导出任务" :image-size="60" />
        </el-tab-pane>
      </el-tabs>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, shallowRef } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { excelApi, tagApi } from '@/api';
import { useAuthStore } from '@/stores/auth';
import ImportTaskTable from '@/components/ImportTaskTable.vue';
import { SPECIAL_TASK_TYPES } from '@/utils/importTask';
import { saveBlobAsDownload } from '@/utils/blobDownload';

const auth = useAuthStore();

/**
 * ===== 更新导入的常量（集中在这里，别散成魔法字符串）=====
 *
 * 可更新字段白名单：**必须与后端 import-update 的白名单逐字一致**。
 * 多传一个后端会拒整批（400），少传则用户以为改了其实没改——两种都是静默出错。
 * 顺序即勾选框顺序：手机号、地址是这次现场反馈的主诉，放前面。
 */
const UPDATE_FIELDS: Record<string, string> = {
  phone: '手机号',
  phone_backup: '备用手机号',
  hukou_address: '户籍地址',
  live_address: '实际居住地址',
  village: '所属村庄',
  grid_id: '所属网格',
};
const UPDATE_FIELD_LIST = Object.entries(UPDATE_FIELDS).map(([key, label]) => ({ key, label }));

/**
 * 批次状态 → 中文 + el-tag 颜色。
 * PREVIEW 只是算过差异、还没写库，所以用灰色而不是绿色，免得误以为已经更新过了。
 */
const UPDATE_BATCH_STATUS: Record<string, { label: string; tag: string }> = {
  PREVIEW: { label: '待确认', tag: 'info' },
  APPLIED: { label: '已更新', tag: 'success' },
  UNDONE: { label: '已撤销', tag: 'warning' },
  FAILED: { label: '失败', tag: 'danger' },
};

const activeTab = ref('import');
const loading = ref(false);
const exportLoading = ref(false);
const exporting = ref(false);
const tasks = ref<any[]>([]);
/** 名单打标签 + 三类专项台账，合并成一张任务记录表（用「类型」列区分） */
const kgAllTasks = ref<any[]>([]);
const kgLoading = ref(false);
const exportTasks = ref<any[]>([]);

/**
 * 导出可选字段：**从后端取，不在前端硬编码**。
 *
 * 这里原先抄了一份字段表，与后端 EXPORT_FIELDS 已经漂移（少了所属村庄与全部标签），
 * 用户勾不到这些列，但后端一直支持。现在 GET /excel/export-fields 是唯一来源。
 */
const exportFields = ref<{ key: string; label: string }[]>([]);

/** 人员标签：导出按标签圈人时用（不选标签 = 导出全部人员） */
const personTags = ref<any[]>([]);

const exportForm = reactive({
  fields: [] as string[],
  /** 多选标签的 id 列表，后端接收逗号分隔字符串 */
  tagIds: [] as number[],
  /** ANY=命中任一（默认），ALL=同时具备全部 */
  tagMode: 'ANY' as 'ANY' | 'ALL',
  /** 默认只导在册：历史档案（迁出/死亡）通常不在导出诉求里 */
  activeOnly: true,
});

/** 加载导出字段与人员标签；失败时提示，不阻塞页面其它页签 */
async function loadExportMeta() {
  try {
    const [fields, tags] = await Promise.all([
      excelApi.exportFields(),
      tagApi.definitions({ pageSize: 200, objectType: 'PERSON' }),
    ]);
    exportFields.value = fields.data || [];
    personTags.value = (tags.data.list || []).filter((t: any) => t.enabled === 1);
    // 默认全选字段：用户点「导出」通常就是要完整一份
    if (!exportForm.fields.length) exportForm.fields = exportFields.value.map((f) => f.key);
  } catch {
    ElMessage.error('导出字段加载失败，请稍后重试');
  }
}

const STATUS_LABEL: Record<string, string> = { PENDING: '待处理', RUNNING: '处理中', SUCCESS: '成功', FAILED: '失败', PARTIAL: '部分成功' };
const STATUS_TAG: Record<string, any> = { SUCCESS: 'success', FAILED: 'danger', PARTIAL: 'warning', RUNNING: 'primary', PENDING: 'info' };
function statusLabel(s: string) { return STATUS_LABEL[s] || s; }
function statusTag(s: string): any { return STATUS_TAG[s] || 'info'; }

function beforeUpload(file: File) {
  const ok = /\.(xlsx|xls)$/i.test(file.name);
  if (!ok) ElMessage.error('仅支持 .xlsx / .xls 文件');
  return ok;
}

async function doImport(options: any) {
  const fd = new FormData();
  fd.append('file', options.file);
  fd.append('batchNo', `IMP${Date.now()}`);
  loading.value = true;
  try {
    const res: any = await excelApi.import(fd);
    const d = res.data;
    const pendingTip = d.pending ? `，${d.pending} 条转入待核查` : '';
    ElMessage.success({ message: `导入完成：成功 ${d.success} 条，失败 ${d.fail} 条${pendingTip}`, duration: 4000 });
    loadTasks();
  } catch {
    // 错误已由拦截器提示；这里刷新列表，让用户看到该批次被标记为「失败」而不是一直处理中
    loadTasks();
  } finally {
    loading.value = false;
  }
}

/** ===== 重点人群导入：两种模式（名单打标签 / 专项台账）===== */
const kgMode = ref<'list' | 'special'>('list');

/** ===== 专项台账导入（残疾人 / 特困供养 / 低保） ===== */
const specialTypes = ref<any[]>([]);
const spForm = reactive({ type: 'disability' });
const spResult = ref<any>(null);
const currentSpecial = computed(() => specialTypes.value.find((t) => t.type === spForm.type) || null);

/** 重点人群导入涉及的全部 task_type：名单 + 三类专项，用于合并任务记录 */
const KG_TASK_TYPES = ['KEY_GROUP', ...SPECIAL_TASK_TYPES] as const;

function onSpecialTypeChange() {
  spResult.value = null; // 切换类型时清掉上一类的结果，避免误读
}

async function loadSpecialTypes() {
  try {
    const res: any = await excelApi.specialTypes();
    specialTypes.value = res.data || [];
  } catch { specialTypes.value = []; }
}

async function downloadSpecialTemplate() {
  if (!spForm.type) return;
  const res: any = await excelApi.specialTemplate(spForm.type);
  await saveBlobAsDownload(res.data, `special_${spForm.type}_template.xlsx`);
}

async function doImportSpecial(options: any) {
  if (!spForm.type) { ElMessage.warning('请先选择台账类型'); return; }
  const label = currentSpecial.value?.label || '专项台账';
  const fd = new FormData();
  fd.append('file', options.file);
  fd.append('type', spForm.type);
  fd.append('batchNo', `${spForm.type.slice(0, 2).toUpperCase()}${Date.now()}`);
  loading.value = true;
  try {
    const res: any = await excelApi.importSpecial(fd);
    spResult.value = res.data;
    const d = res.data;
    // 把「更新人数」与「残疾档案数」分开说明：
    // 用户填了残疾两列却只看到「更新 N 人」会误以为残疾信息没导入
    const dd = d.disabilityUpserts ? `，残疾档案 ${d.disabilityUpserts} 份` : '';
    ElMessage.success({
      message: `${label}：更新 ${d.updated} 人${dd}，新增标签 ${d.tagged} 条${d.fail ? `，失败 ${d.fail} 条（可下载错误行查看原因）` : ''}`,
      duration: 5000,
    });
    loadTasks();
    loadKgTasks();
  } catch {
    loadTasks();
    loadKgTasks();
  } finally {
    loading.value = false;
  }
}

/** ===== 重点人群名单导入 ===== */
const kgTypes = ref<any[]>([]);
const kgForm = reactive({ defaultCode: '', applyMode: 'ACTIVE' });
const kgResult = ref<any>(null);
const kgTypeText = computed(() => kgTypes.value.map((t: any) => t.label).join('、'));

/** 结果卡片状态文案（与任务记录表保持一致） */
function kgStatusText(s: string) {
  if (s === 'SUCCESS') return '全部成功';
  if (s === 'FAILED') return '导入失败';
  if (s === 'PARTIAL') return '部分成功';
  return s || '已完成';
}
function kgTagType(s: string): any {
  if (s === 'SUCCESS') return 'success';
  if (s === 'FAILED') return 'danger';
  return 'warning';
}

async function loadKgTypes() {
  try {
    const res: any = await excelApi.keyGroupTypes();
    kgTypes.value = res.data;
  } catch { kgTypes.value = []; }
}

async function downloadKeyGroupTemplate() {
  const res: any = await excelApi.keyGroupTemplate();
  await saveBlobAsDownload(res.data, 'keygroup_import_template.xlsx');
}

async function doImportKeyGroup(options: any) {
  const fd = new FormData();
  fd.append('file', options.file);
  fd.append('batchNo', `KG${Date.now()}`);
  if (kgForm.defaultCode) fd.append('defaultCode', kgForm.defaultCode);
  fd.append('applyMode', kgForm.applyMode);
  loading.value = true;
  try {
    const res: any = await excelApi.importKeyGroup(fd);
    kgResult.value = res.data;
    const d = res.data;
    ElMessage.success({
      message: `匹配 ${d.matched} 人，新增标签 ${d.tagged} 条${d.skipped ? `，跳过 ${d.skipped} 条` : ''}${d.fail ? `，失败 ${d.fail} 条` : ''}`,
      duration: 4000,
    });
    loadTasks();
    loadKgTasks();
  } catch {
    loadTasks();
    loadKgTasks();
  } finally {
    loading.value = false;
  }
}

async function downloadTemplate() {
  const res: any = await excelApi.template();
  await saveBlobAsDownload(res.data, 'population_import_template.xlsx');
}

/** 更新导入专用模板（9 列）：只摆出能从这条通道改的字段，免得误以为家庭编号也能改 */
async function downloadUpdateTemplate() {
  const res: any = await excelApi.updateTemplate();
  await saveBlobAsDownload(res.data, 'update_import_template.xlsx');
}

/**
 * 导出预检结果：用户填过的值 + 「行号 / 判定 / 原因」附注，改完整份重新上传。
 * 为什么要有：冲突/跳过在网页上只能逐条看，几十上百条没法照着改再回传。
 */
async function exportBatch(row: any) {
  const id = row.batchId ?? row.id;
  if (!id) return;
  exportingBatchId.value = id;
  try {
    const res: any = await excelApi.exportImportUpdate(id);
    await saveBlobAsDownload(res.data, `update_preview_${row.batchNo || id}.xlsx`);
  } finally {
    exportingBatchId.value = null;
  }
}

async function loadTasks() {
  loading.value = true;
  try {
    const res = await excelApi.importTasks({ page: 1, pageSize: 50 });
    tasks.value = res.data.list;
  } finally { loading.value = false; }
}

/**
 * 重点人群导入任务记录：名单打标签 + 三类专项台账合并成一张表。
 * 后端按单个 task_type 过滤，因此按类型分别拉取后合并（页面每开一次 4 个请求，可接受）。
 */
async function loadKgTasks() {
  kgLoading.value = true;
  try {
    const lists = await Promise.all(
      KG_TASK_TYPES.map((taskType) => excelApi.importTasks({ page: 1, pageSize: 50, taskType }))
    );
    kgAllTasks.value = lists
      .flatMap((r: any) => r.data?.list || [])
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  } catch {
    kgAllTasks.value = [];
  } finally {
    kgLoading.value = false;
  }
}

async function downloadErrors(row: any) {
  const res: any = await excelApi.downloadErrors(row.id);
  await saveBlobAsDownload(res.data, `import_errors_${row.id}.xlsx`);
}

async function doExport() {
  if (!exportForm.fields.length) { ElMessage.warning('请至少勾选一个导出字段'); return; }
  exporting.value = true;
  try {
    const res: any = await excelApi.export({
      // 后端 fields 是字符串数组；tagIds 是逗号分隔字符串（两处口径不同，别混）
      fields: exportForm.fields,
      tagIds: exportForm.tagIds.length ? exportForm.tagIds.join(',') : undefined,
      tagMode: exportForm.tagMode,
      activeOnly: exportForm.activeOnly,
    });
    const scope = exportForm.tagIds.length
      ? `（${exportForm.tagIds.length} 个标签${exportForm.tagMode === 'ALL' ? '，全部具备' : '，命中任一'}）`
      : '';
    ElMessage.success(`导出完成，共 ${res.data.total} 条${scope}`);
    loadExportTasks();
  } finally { exporting.value = false; }
}

async function loadExportTasks() {
  exportLoading.value = true;
  try {
    const res = await excelApi.exportTasks();
    exportTasks.value = res.data;
  } finally { exportLoading.value = false; }
}

async function downloadExport(row: any) {
  const res: any = await excelApi.downloadExport(row.id);
  await saveBlobAsDownload(res.data, `population_export_${row.id}.xlsx`);
}

/**
 * ===== 更新导入：按身份证号匹配已有档案，只改白名单字段 =====
 *
 * 现场拿回来的是「重新核对过的名单」，而 `/excel/import` 只做新增（身份证已存在就整行失败），
 * 几千行手改不现实。所以这里走「预检 → 确认 → 落库」三步：
 * 预检把每一格的「旧值 → 新值」摊开给人看（不写库，可以反复上传），
 * 确认后才 apply，并留下 30 天内可撤销的变更记录。
 */

/** 预检/执行/批次三类响应只在页面内部用完即弃，这里只声明用到的形状 */
interface UpdateFieldDiff {
  field: string;
  label: string;
  oldValue: string;
  newValue: string;
}
interface UpdatePreviewRow {
  rowNo: number;
  personId: number;
  personNo: string;
  name: string;
  idCard: string;
  changes: UpdateFieldDiff[];
  /** 表里有值但不在白名单里（如姓名、家庭编号），只能去对应模块改 */
  ignored: UpdateFieldDiff[];
}
interface UpdateReasonRow {
  rowNo: number;
  name: string;
  idCard: string;
  reason: string;
}
interface UpdateNewRow {
  rowNo: number;
  name: string;
  idCard: string;
}
interface UpdatePreview {
  batchId: number;
  batchNo: string;
  fileName: string;
  total: number;
  counts: { update: number; same: number; conflict: number; skipped: number; newPerson: number };
  updateRows: UpdatePreviewRow[];
  conflictRows: UpdateReasonRow[];
  skippedRows: UpdateReasonRow[];
  newPersonRows: UpdateNewRow[];
  truncated: { update: boolean; conflict: boolean; skipped: boolean; newPerson: boolean };
}
interface UpdateApplyResult {
  batchId: number;
  updated: number;
  lockSkipped: number;
  failed: Array<{ personId: number; name: string; reason: string }>;
}

/**
 * 预检结果用 shallowRef 存：updateRows 最多 500 条、每条还挂着 changes / ignored 两个数组，
 * 深响应式会把这些全包成 Proxy（上千个对象），而这份数据只会整块替换、从不改内部字段。
 */
const previewData = shallowRef<UpdatePreview | null>(null);
const applyResult = shallowRef<UpdateApplyResult | null>(null);
const previewing = ref(false);
const applying = ref(false);
/** 预检结果分组：一次只渲染一组，四张表（各 500 行）同时进 DOM 没必要 */
const updRowGroup = ref<'update' | 'conflict' | 'skipped' | 'newPerson'>('update');
/** 默认全选 6 个字段：用户上传核对过的名单，通常就是这几列都要覆盖 */
const updForm = reactive({ fields: Object.keys(UPDATE_FIELDS), reason: '' });
const updBatches = ref<any[]>([]);
const updBatchesLoading = ref(false);
const undoingId = ref<number | null>(null);
/** 正在导出的批次 id（预检结果与批次列表共用一份状态） */
const exportingBatchId = ref<number | null>(null);
const updBatchPage = reactive({ page: 1, pageSize: 10, total: 0 });

/** 撤销窗口与后端一致（30 天）；超过就只留记录、不给按钮，免得点了必然失败 */
const UNDO_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const updStepActive = computed(() => {
  if (applyResult.value) return 3;
  if (previewData.value) return 2;
  return 1;
});

/** 当前分组对应的行数组（「将更新」单独渲染，因为它要展示差异） */
const updRowsOfGroup = computed<any[]>(() => {
  const d = previewData.value;
  if (!d) return [];
  if (updRowGroup.value === 'conflict') return d.conflictRows;
  if (updRowGroup.value === 'skipped') return d.skippedRows;
  return d.newPersonRows;
});

const updGroupCount = computed(() => {
  const d = previewData.value;
  return d ? d.counts[updRowGroup.value] : 0;
});

const updGroupTruncated = computed(() => !!previewData.value?.truncated[updRowGroup.value]);

/** 数量统一带千分位：几千行的名单，裸数字看不出量级 */
function fmtNum(v?: number | null): string {
  return Number(v || 0).toLocaleString('zh-CN');
}

function updStatusLabel(s: string) {
  return UPDATE_BATCH_STATUS[s]?.label || s || '—';
}
function updStatusTag(s: string): any {
  return UPDATE_BATCH_STATUS[s]?.tag || 'info';
}

/**
 * 撤销按钮的显示条件：状态必须是 APPLIED（PREVIEW 还没写库、UNDONE 已经撤过、
 * FAILED 没得撤），且执行时间在 30 天内。
 */
function canUndoUpdate(row: any): boolean {
  if (row.status !== 'APPLIED' || !row.appliedAt) return false;
  const t = parseDbTime(row.appliedAt);
  return Number.isFinite(t) && Date.now() - t <= UNDO_WINDOW_MS;
}

/**
 * 解析后端时间。mysql2 的 DATETIME 经 JSON 序列化后是 ISO 串
 * （"2026-12-10T09:04:30.000Z"），但个别接口会把日期列原样当字符串返回
 * （"2026-12-10 09:04:30"）。后者 Safari 与部分 Firefox 解析成 Invalid Date，
 * 会让撤销按钮凭空消失，所以只有非 ISO 串才换成斜杠再解析。
 */
function parseDbTime(v: any): number {
  if (!v) return NaN;
  if (v instanceof Date) return v.getTime();
  const s = String(v);
  return new Date(s.includes('T') ? s : s.replace(/-/g, '/')).getTime();
}

async function doPreviewUpdate(options: any) {
  const fd = new FormData();
  fd.append('file', options.file);
  // 不传 batchNo：批次号由后端生成并在响应里回传，前端自造一个反而容易在重试时撞号
  previewing.value = true;
  // 换文件重来，上一次的执行结果不再对应当前预检
  applyResult.value = null;
  try {
    const res: any = await excelApi.previewImportUpdate(fd);
    previewData.value = res.data;
    updRowGroup.value = 'update';
    // 每次预检都恢复全选：上一批手工取消的勾选不该悄悄带到新名单上
    updForm.fields = Object.keys(UPDATE_FIELDS);
    updForm.reason = '';
    const c = res.data.counts;
    ElMessage.success({
      message: `预检完成：将更新 ${fmtNum(c.update)} 条，与库一致 ${fmtNum(c.same)} 条，冲突 ${fmtNum(c.conflict)} 条，跳过 ${fmtNum(c.skipped)} 条`,
      duration: 5000,
    });
    loadUpdateBatches();
  } catch {
    // 错误已由拦截器提示；把上一次的预检结果清掉，避免用户对着旧差异点「确认更新」
    previewData.value = null;
  } finally {
    previewing.value = false;
  }
}

/**
 * 确认更新。写库前必须二次确认：这一步会覆盖几千条正式档案，
 * 而「撤销」只能回到本次导入前的样子（期间被人改过的格子还会跳过），
 * 所以文案要把不可逆的部分和撤销窗口都说清楚。
 */
async function doApplyUpdate() {
  const p = previewData.value;
  if (!p) return;
  if (!updForm.fields.length) {
    ElMessage.warning('至少要选一个要更新的字段');
    return;
  }
  const fieldText = updForm.fields.map((k) => UPDATE_FIELDS[k] || k).join('、');
  try {
    await ElMessageBox.confirm(
      `将更新 ${fmtNum(p.counts.update)} 条人员档案的 ${updForm.fields.length} 个字段（${fieldText}）。` +
        `更新会写入变更记录，30 天内可在下方批次列表里撤销。\n\n` +
        `注意：更新直接覆盖库里现有的值，撤销也只能回到「本次导入前」的样子；` +
        `预检之后又被人手工改过的格子，撤销时会跳过不动。`,
      '确认更新正式档案',
      { type: 'warning', confirmButtonText: '确认更新', cancelButtonText: '再看看' }
    );
  } catch {
    return; // 用户取消
  }
  applying.value = true;
  try {
    const res: any = await excelApi.applyImportUpdate({
      batchId: p.batchId,
      fields: updForm.fields,
      reason: updForm.reason || undefined,
    });
    applyResult.value = res.data;
    const d = res.data;
    const extra = [
      d.lockSkipped ? `${fmtNum(d.lockSkipped)} 条因预检后被别人改过而跳过` : '',
      d.failed?.length ? `${fmtNum(d.failed.length)} 条失败` : '',
    ]
      .filter(Boolean)
      .join('，');
    ElMessage.success({
      message: `更新完成：成功 ${fmtNum(d.updated)} 条${extra ? `，${extra}` : ''}`,
      duration: 5000,
    });
    loadUpdateBatches();
  } finally {
    applying.value = false;
  }
}

async function undoUpdateBatch(row: any) {
  try {
    await ElMessageBox.confirm(
      '撤销会把这些人的这些字段改回导入前的值；如果某格在那之后又被人改过，那一格会跳过不动。',
      '撤销这次更新',
      { type: 'warning', confirmButtonText: '确认撤销', cancelButtonText: '取消' }
    );
  } catch {
    return; // 用户取消
  }
  undoingId.value = row.id;
  try {
    const res: any = await excelApi.undoImportUpdate(row.id);
    const d = res.data || {};
    ElMessage.success({
      message: `已撤销：恢复 ${fmtNum(d.restored)} 条${d.skipped ? `，${fmtNum(d.skipped)} 条因之后被改过而跳过` : ''}`,
      duration: 5000,
    });
    loadUpdateBatches();
  } finally {
    undoingId.value = null;
  }
}

async function loadUpdateBatches() {
  updBatchesLoading.value = true;
  try {
    const res: any = await excelApi.importUpdateBatches({
      page: updBatchPage.page,
      pageSize: updBatchPage.pageSize,
    });
    updBatches.value = res.data?.list || [];
    updBatchPage.total = Number(res.data?.total || 0);
  } catch {
    updBatches.value = [];
  } finally {
    updBatchesLoading.value = false;
  }
}

onMounted(() => {
  loadTasks();
  loadKgTasks();
  loadExportTasks();
  loadKgTypes();
  loadSpecialTypes();
  loadExportMeta();
  loadUpdateBatches();
});
</script>

<style scoped>
.page { display: flex; flex-direction: column; gap: 16px; }
.card-title { font-size: var(--font-size-base); font-weight: 600; margin-bottom: 14px; }
.import-box { padding: 8px 0; }
.steps { margin-bottom: 20px; }
.import-actions { display: flex; gap: 12px; align-items: center; }
.export-box { padding: 4px 0; }
.rule-list { line-height: 1.9; font-size: var(--font-size-sm); }
/* 重点人群导入 */
.kg-config { display: flex; flex-wrap: wrap; gap: 20px; align-items: center; margin-bottom: 14px; }
.kg-field { display: flex; align-items: center; gap: 8px; }
/* 重点人群导入的两种模式切换 */
.mode-switch { margin-bottom: 14px; }
/* 专项台账：当前类型的列预览 */
.sp-cols {
  margin: 0 0 16px;
  padding: 12px 14px;
  background: var(--color-bg-subtle);
  border-radius: var(--radius-button);
}
.sp-cols-title { font-size: var(--font-size-sm); color: var(--color-text-regular); margin-bottom: 8px; }
.sp-col-tags { display: flex; flex-wrap: wrap; gap: 6px; }
.kg-label { font-size: var(--font-size-sm); color: var(--color-text-regular); }
.kg-result {
  margin-top: 16px; padding: 16px; border: 1px solid var(--color-border);
  border-radius: var(--radius-button); background: var(--color-bg-subtle);
}
.kg-result-title { font-size: var(--font-size-base); font-weight: 600; display: flex; align-items: center; gap: 8px; }
.kg-stats { display: flex; flex-wrap: wrap; gap: 28px; margin: 12px 0; }
.kgs-item { display: flex; flex-direction: column; }
.kgs-item .num { font-size: var(--font-size-lg); font-weight: 700; line-height: 1.2; }
.kgs-item .lbl { font-size: var(--font-size-xs); color: var(--color-text-secondary); }
.kgs-item.is-ok .num { color: var(--color-success); }
.kgs-item.is-bad .num { color: var(--color-danger); }
.kg-result-ops { display: flex; gap: 8px; }
/* 更新导入：预检计数卡 */
.upd-file-hint { font-size: var(--font-size-sm); color: var(--color-text-secondary); }
.upd-cards { display: flex; flex-wrap: wrap; gap: 14px; margin: 18px 0 14px; }
.upd-card {
  flex: 1 1 120px; display: flex; flex-direction: column; gap: 2px;
  padding: 12px 14px; border: 1px solid var(--color-border);
  border-radius: var(--radius-button); background: var(--color-bg-subtle);
}
.upd-card .num { font-size: var(--font-size-lg); font-weight: 700; line-height: 1.2; }
.upd-card .lbl { font-size: var(--font-size-xs); color: var(--color-text-secondary); }
.upd-card.is-update .num { color: var(--color-primary); }
.upd-card.is-warn .num { color: var(--color-warning); }
.upd-card.is-bad .num { color: var(--color-danger); }
.upd-card.is-muted .num { color: var(--color-text-secondary); }
.upd-group-switch { margin-bottom: 10px; }
/* 预检结果导出：按钮与说明同一行，说明只占一行、不抢视觉重量 */
.upd-export-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 10px; }
/* 差异逐格：旧值灰、新值绿，一眼看出改了什么 */
.upd-diff { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; line-height: 1.9; }
.upd-diff-label { min-width: 74px; color: var(--color-text-regular); }
.upd-diff-old { color: var(--color-text-secondary); text-decoration: line-through; }
.upd-diff-arrow { color: var(--color-text-placeholder); }
.upd-diff-new { color: var(--color-success); font-weight: 600; }
.upd-diff.is-ignored { color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.upd-truncated {
  margin-top: 10px; padding: 8px 12px; font-size: var(--font-size-sm);
  color: var(--color-warning); background: var(--color-orange-light);
  border-radius: var(--radius-button);
}
.upd-fields {
  margin-top: 18px; padding: 14px; border: 1px solid var(--color-border);
  border-radius: var(--radius-button);
}
.upd-fields-title { font-size: var(--font-size-base); font-weight: 600; margin-bottom: 10px; }
.upd-hint { font-size: var(--font-size-sm); color: var(--color-text-secondary); }
.upd-hint.is-bad { color: var(--color-danger); }
.upd-apply { display: flex; align-items: center; gap: 12px; margin-top: 18px; }
.upd-result {
  margin-top: 16px; padding: 16px; border: 1px solid var(--color-border);
  border-radius: var(--radius-button); background: var(--color-bg-subtle);
}
.upd-result-title {
  font-size: var(--font-size-base); font-weight: 600;
  display: flex; align-items: center; gap: 8px; margin-bottom: 10px;
}
.upd-stats { display: flex; flex-wrap: wrap; gap: 28px; margin: 10px 0 12px; }
.upd-stat { display: flex; flex-direction: column; }
.upd-stat .num { font-size: var(--font-size-lg); font-weight: 700; line-height: 1.2; }
.upd-stat .num.is-ok { color: var(--color-success); }
.upd-stat .num.is-bad { color: var(--color-danger); }
.upd-stat .lbl { font-size: var(--font-size-xs); color: var(--color-text-secondary); }
.upd-muted { color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.upd-pager { display: flex; justify-content: flex-end; margin-top: 12px; }
</style>
