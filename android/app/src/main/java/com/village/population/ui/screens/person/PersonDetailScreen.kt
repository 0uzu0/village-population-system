package com.village.population.ui.screens.person

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.material3.Icon
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Phone
import androidx.compose.material.icons.filled.PhotoCamera
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.village.population.data.remote.dto.FamilyDetailDto
import com.village.population.data.remote.dto.FamilyMemberDto
import com.village.population.data.remote.dto.FileDto
import com.village.population.data.remote.dto.PersonChangeDto
import com.village.population.data.remote.dto.PersonDto
import com.village.population.data.repository.FamilyRepository
import com.village.population.data.repository.FileRepository
import com.village.population.data.repository.PersonRepository
import kotlinx.coroutines.CancellationException
import com.village.population.ui.LocalAppContainer
import com.village.population.ui.components.ActionButton
import com.village.population.ui.components.AppDivider
import com.village.population.ui.components.AppTopBar
import com.village.population.ui.components.CollapsibleRow
import com.village.population.ui.components.ErrorBox
import com.village.population.ui.components.InfoEntry
import com.village.population.ui.components.InfoRows
import com.village.population.ui.components.LoadingBox
import com.village.population.ui.components.OfflineBanner
import com.village.population.ui.components.SectionCard
import com.village.population.ui.components.TagPill
import com.village.population.ui.components.clickableNoRipple
import com.village.population.ui.components.parseHexColor
import com.village.population.ui.theme.AppTheme
import com.village.population.ui.theme.AppShapes
import com.village.population.ui.theme.AppTokens
import com.village.population.util.DateText
import com.village.population.util.PersonText
import com.village.population.util.dial
import com.village.population.util.toUserMessage
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.File

data class PersonDetailUiState(
    val loading: Boolean = true,
    val error: String? = null,
    val person: PersonDto? = null,
    val fromCache: Boolean = false,
    val savedAt: Long = 0L,
    val message: String? = null,
    /** 这个人的现场照片（按拍照时间倒序，后端已排好） */
    val photos: List<FileDto> = emptyList(),
    val photosLoading: Boolean = false,
    /** 正在放大查看的那张（null = 没在看） */
    val viewing: FileDto? = null,
    /** 同户成员所在的那个户；未归户或没权限时为 null，此时家庭卡只显示原有的两行 */
    val family: FamilyDetailDto? = null,
)

class PersonDetailViewModel(
    private val repo: PersonRepository,
    private val families: FamilyRepository,
    private val files: FileRepository,
    private val personId: Int,
) : ViewModel() {

    private val _state = MutableStateFlow(PersonDetailUiState())
    val state: StateFlow<PersonDetailUiState> = _state.asStateFlow()

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val result = repo.detail(personId)
                _state.update {
                    it.copy(
                        loading = false,
                        person = result.value,
                        fromCache = result.fromCache,
                        savedAt = result.savedAt,
                    )
                }
                loadFamily(result.value.familyId)
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.toUserMessage()) }
            }
        }
    }

    /**
     * 同户成员。
     *
     * **失败必须静默**：这个卡片是「顺带看一眼」的信息，
     * 没有 family:view 权限、或者断网且没缓存过，都不该让整页变成错误页——
     * 人物档案本身仍然是要看的。所以这里不用 try/catch 往外抛，直接丢掉。
     */
    private fun loadFamily(familyId: Int?) {
        if (familyId == null || familyId <= 0) {
            _state.update { it.copy(family = null) }
            return
        }
        viewModelScope.launch {
            runCatching { families.detail(familyId) }
                .onSuccess { result -> _state.update { it.copy(family = result.value) } }
                .onFailure { _state.update { it.copy(family = null) } }
        }
    }

    /**
     * 现场照片。**失败不转成整页错误**：照片是附加信息，
     * 权限不足或断网时人物档案本身仍然要看得到，不能因为图片区而整页报错。
     */
    fun loadPhotos() {
        viewModelScope.launch {
            _state.update { it.copy(photosLoading = true) }
            runCatching { files.list(bizType = "PERSON", bizId = personId).list }
                .onSuccess { list -> _state.update { it.copy(photos = list, photosLoading = false) } }
                .onFailure { _state.update { it.copy(photosLoading = false) } }
        }
    }

    fun view(photo: FileDto?) = _state.update { it.copy(viewing = photo) }

    fun consumeMessage() = _state.update { it.copy(message = null) }

    /**
     * 删除一张现场照片。
     *
     * 后端会连同磁盘上的物理文件一起删，**不可恢复**，
     * 所以调用之前必须由 UI 层向用户要一次确认（见 PhotoViewerDialog）。
     * 失败时把后端给的中文原因透到页面上：常见的两种是「只能删除自己上传的文件」
     * 和权限不足，含糊一句「删除失败」会让人反复重试。
     */
    fun removePhoto(photo: FileDto) {
        viewModelScope.launch {
            runCatching { files.remove(photo.id) }
                .onSuccess {
                    _state.update {
                        it.copy(
                            photos = it.photos.filterNot { p -> p.id == photo.id },
                            viewing = null,
                            message = "已删除这张现场照片",
                        )
                    }
                }
                .onFailure { _state.update { s -> s.copy(message = it.toUserMessage()) } }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PersonDetailScreen(
    personId: Int,
    onBack: () -> Unit,
    onEdit: () -> Unit,
    onCapture: () -> Unit,
    /** 点同户成员切到那个人：入户时「这家还有谁」是连着的，不该退出重搜 */
    onOpenPerson: (Int) -> Unit,
) {
    val context = LocalContext.current
    val tokens = AppTheme.tokens
    val container = LocalAppContainer.current
    val vm: PersonDetailViewModel = com.village.population.ui.containerViewModel {
        PersonDetailViewModel(it.personRepository, it.familyRepository, it.fileRepository, personId)
    }
    val state by vm.state.collectAsStateWithLifecycle()

    // 每次进入这一屏都重拉一次：Navigation Compose 只组合当前目的地，
    // 从「拍照留痕」回来时本屏会重新进入组合，新上传的照片立刻就能看到。
    LaunchedEffect(personId) {
        vm.load()
        vm.loadPhotos()
    }

    val person = state.person

    Scaffold(
        topBar = {
            // 标题用固定的「人员详情」而不是人名：人名就在下面第一张卡片上，
            // 页头再写一遍会挤掉返回键右侧的空间，滚动时也没有额外信息量。
            //
            // 「编辑」放在右上角而不是内容流末尾：上一版是滚到底才出现的一颗
            // 全宽蓝按钮，页面读完之后孤零零挂在最后一行「数据来源」下面，
            // 既像状态条又像广告条，视觉上没有落点。详情页的主操作属于标题栏
            // ——它不随滚动消失，也不占用内容区的垂直空间。
            AppTopBar(
                title = "人员详情",
                onBack = onBack,
                actions = {
                    Box(
                        Modifier
                            .height(44.dp)
                            .clickableNoRipple(true, onEdit)
                            .padding(horizontal = 14.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            "编辑",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = tokens.brandStrong,
                        )
                    }
                },
            )
        },
        // 底部操作栏不设：这一屏没有"页面级主按钮"了——编辑进了标题栏，
        // 拨打与拍照在名片下，页面末尾只留数据来源一行小字。
    ) { padding ->
        when {
            state.loading && person == null -> LoadingBox(Modifier.padding(padding))
            state.error != null && person == null -> ErrorBox(state.error!!, Modifier.padding(padding)) { vm.load() }
            person == null -> ErrorBox("人员不存在", Modifier.padding(padding))
            else -> Column(
                Modifier
                    .fillMaxSize()
                    .padding(padding)
                    .verticalScroll(rememberScrollState())
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(11.dp),
            ) {
                if (state.fromCache) {
                    OfflineBanner("离线缓存数据（${DateText.describeAge(state.savedAt)}）")
                }

                // 删除照片这类操作的结果。显示几秒自己消失：
                // 操作已经成功了，再留一行常驻文字会让页面看起来像还有事没办完
                state.message?.let { msg ->
                    LaunchedEffect(msg) {
                        delay(2500L)
                        vm.consumeMessage()
                    }
                    Text(msg, style = MaterialTheme.typography.bodyMedium, color = tokens.green)
                }

                // 名片（设计稿 v4 detail-hero）：**横向**头像 + 姓名 + 性别年龄生日 + 标签，
                // 下方紧跟两枚 44dp 动作按钮（拨打 / 拍照留痕）。
                //
                // 为什么从「居中大头像」改成「横向名片」：上一版是纵向居中排布，
                // 头像 66dp + 名字 + 副标题 + 标签行，光这张卡就 190dp；
                // 而这一屏真正长的是后面七张卡。横向排布把同一批信息压到 100dp 以内，
                // 换来的是「动作按钮能进首屏」——走访时打电话与拍照是最高频的两件事，
                // 原本一个是一行 30dp 的彩色文字、一个是第三张卡里的 TextButton，
                // 都得先找到它们。
                Surface(
                    color = MaterialTheme.colorScheme.surface,
                    shape = RoundedCornerShape(AppShapes.card),
                    border = BorderStroke(1.dp, tokens.line2),
                    shadowElevation = AppShapes.cardElevation,
                    tonalElevation = 0.dp,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.fillMaxWidth().padding(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            // 54dp 头像 + 2dp 白环 + 柔和阴影（设计稿 .d-ava）
                            Box(
                                Modifier
                                    .size(54.dp)
                                    .shadow(AppShapes.cardElevation, CircleShape)
                                    .background(tokens.brandLight, CircleShape)
                                    .border(2.dp, Color.White, CircleShape),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    person.name.take(1),
                                    style = MaterialTheme.typography.titleMedium.copy(fontSize = 21.sp),
                                    fontWeight = FontWeight.Bold,
                                    color = tokens.brandStrong,
                                )
                            }
                            Spacer(Modifier.width(13.dp))
                            Column(Modifier.weight(1f)) {
                                Text(
                                    person.name,
                                    style = MaterialTheme.typography.titleMedium.copy(fontSize = 22.sp),
                                    fontWeight = FontWeight.ExtraBold,
                                    color = tokens.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Spacer(Modifier.height(2.dp))
                                // 生日不在这里再写一遍：下方「基本信息」有精确日期。
                                // 名片副标题只回答「男的女的、多大」，那是核人时第一眼要的
                                Text(
                                    listOfNotNull(
                                        if (person.gender == "FEMALE") "女" else "男",
                                        (person.age ?: DateText.ageOf(person.birthDate))?.let { "$it 岁" },
                                    ).joinToString(" · "),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = tokens.ink3,
                                )
                            }
                        }

                        // 标签行独占一整行，不再塞在头像右侧那条窄列里。
                        //
                        // 塞在窄列里的问题是实打实的：那一列只有「卡片宽度 − 头像 54dp
                        // − 间距」≈ 230dp，四个标签加状态就要换行；一旦换行，这一列比
                        // 头像高，行高被撑开，下面的按钮行跟着压上来——真机上就出现过
                        // 标签被按钮切掉半个字。整行摆放后宽度多出 54dp，五个标签能排下，
                        // 排不下也只是自己换行，不会顶到底下的按钮。
                        val (statusText, statusColor) = statusTag(person.status)
                        Spacer(Modifier.height(10.dp))
                        // 状态徽章与标签同一套胶囊（设计稿 .d-tags）：状态其实也是
                        // 一种标签，两种样子摆在一行会读出两种信息层级
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(5.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            TagPill(statusText, statusColor)
                            person.tags.forEach { tag ->
                                TagPill(tag.name, parseHexColor(tag.color, tokens.brand))
                            }
                        }

                        Spacer(Modifier.height(12.dp))

                        // 动作对（M4）：拨打是**实底**——两个手机号任取一个能打的，
                        // 走访时「给他打个电话」比「拍张照」更常发生。
                        //
                        // 按钮上只写「拨打电话」，不再把号码印在按钮里：号码的**正本**
                        // 是下方「基本信息 → 本人电话」，同一个 11 位数字在首屏出现两次，
                        // 既占掉了按钮一半宽度（窄屏上还会被省略号切断），
                        // 也让人怀疑两处是不是同一个号。没号码时这颗按钮直接不出现——
                        // 不做「没有电话」的灰按钮：摆一颗点了没反应的按钮，
                        // 比不摆更让人犹豫。
                        val dialNumber = person.phone?.takeIf { it.isNotBlank() }
                            ?: person.phoneBackup?.takeIf { it.isNotBlank() }
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (dialNumber != null) {
                                ActionButton(
                                    text = "拨打电话",
                                    onClick = { context.dial(dialNumber) },
                                    filled = true,
                                    icon = Icons.Filled.Phone,
                                    height = 44.dp,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                            ActionButton(
                                text = "拍照留痕",
                                onClick = onCapture,
                                icon = Icons.Filled.PhotoCamera,
                                height = 44.dp,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }

                // 现场照片：横滑一行，只负责「看」。
                //
                // 这里原本还有两个添加入口（空态整块可点、末尾一枚虚线「+」），
                // 加上名片下的「拍照留痕」，同一个动作在一屏里出现了三次——
                // 用户站在这里会先犹豫「点哪个」。现在统一收归名片下那枚 44dp 按钮，
                // 这张卡不再放任何按钮：有照片就横滑看，没照片就写明「还没有」。
                // 卡本身留着——「查过了，确实没留过痕」和「这屏没有照片分区」
                // 是两件事，前者也是要报给村里知道的信息。
                SectionCard(title = if (state.photos.isEmpty()) "现场照片" else "现场照片（${state.photos.size}）") {
                    if (state.photos.isEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                Icons.Filled.Image,
                                contentDescription = null,
                                tint = tokens.ink3,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(Modifier.width(8.dp))
                            Text(
                                "还没有现场照片 · 用上方「拍照留痕」拍第一张",
                                style = MaterialTheme.typography.bodySmall,
                                color = tokens.ink3,
                            )
                        }
                    } else {
                        LazyRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            items(state.photos, key = { it.id }) { photo ->
                                PhotoThumb(photo) { vm.view(photo) }
                            }
                        }
                    }
                }

                // 走访记录：把「现场照片」和「档案变更」按天合并成一条时间线。
                //
                // 为什么要有这一块——走访留痕的闭环在展示端还差最后一环：
                // 拍照功能让照片挂上了人（captured_at 是现场按下快门的时间），
                // 档案变更日志（person_change_log）记下了每次改动的缘由，
                // 但以前两处信息各散各的，回访时想知道「上次走访是什么时候、
                // 之后改过什么」要翻两个地方。现在按天倒序合并：
                // 哪天去了、拍了多少张、改了什么、为什么改，一屏看完。
                //
                // 口径说明：照片接口只取第一页 100 条（按拍摄时间倒序），
                // 变更日志后端本身只留最近 50 条——都按「最近」口径展示。
                SectionCard(title = "走访记录") {
                    if (state.photos.isEmpty() && person.changes.isEmpty()) {
                        Text(
                            "还没有走访记录 · 现场拍照或档案变更后会出现在这里",
                            style = MaterialTheme.typography.bodySmall,
                            color = tokens.ink3,
                        )
                    } else {
                        val walkDays = remember(person, state.photos) {
                            buildWalkTimeline(state.photos, person.changes)
                        }
                        walkDays.forEachIndexed { index, day ->
                            if (index > 0) {
                                Spacer(Modifier.height(10.dp))
                                AppDivider()
                                Spacer(Modifier.height(10.dp))
                            }
                            // 日期头：2026-10-16 → 10月16日（去前导零，行文习惯）
                            Text(
                                walkDayLabel(day.dateKey),
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Bold,
                                color = tokens.ink,
                            )
                            day.entries.forEach { entry ->
                                when (entry) {
                                    is WalkEntry.Photos -> {
                                        Spacer(Modifier.height(8.dp))
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Text(
                                                "现场走访拍照 ${entry.photos.size} 张",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = tokens.ink2,
                                            )
                                            entry.timeLabel?.let {
                                                Spacer(Modifier.width(6.dp))
                                                Text(
                                                    it,
                                                    style = MaterialTheme.typography.bodySmall,
                                                    color = tokens.ink3,
                                                )
                                            }
                                        }
                                        Spacer(Modifier.height(6.dp))
                                        // 同一天 N 张缩略图横排；点开复用现有大图查看
                                        LazyRow(
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                            modifier = Modifier.fillMaxWidth(),
                                        ) {
                                            items(entry.photos, key = { it.id }) { photo ->
                                                PhotoThumb(photo) { vm.view(photo) }
                                            }
                                        }
                                    }

                                    is WalkEntry.Change -> {
                                        Spacer(Modifier.height(8.dp))
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            TagPill(
                                                changeTypeLabel(entry.change.changeType),
                                                changeTypeColor(entry.change.changeType, tokens),
                                            )
                                            Spacer(Modifier.width(8.dp))
                                            Text(
                                                entry.change.createdAt ?: "",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = tokens.ink3,
                                            )
                                        }
                                        if (!entry.change.fieldName.isNullOrBlank()) {
                                            Spacer(Modifier.height(3.dp))
                                            Text(
                                                listOf(
                                                    entry.change.fieldName,
                                                    listOfNotNull(
                                                        entry.change.oldValue?.takeIf { it.isNotBlank() },
                                                        entry.change.newValue?.takeIf { it.isNotBlank() },
                                                    ).joinToString(" → ").takeIf { it.isNotBlank() },
                                                ).joinToString("：").takeIf { it.isNotBlank() } ?: entry.change.fieldName,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = tokens.ink2,
                                            )
                                        }
                                        if (!entry.change.reason.isNullOrBlank()) {
                                            Spacer(Modifier.height(2.dp))
                                            Text(
                                                "缘由：${entry.change.reason}",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = tokens.ink3,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        // 照片只拉了第一页 100 条（见 loadPhotos），到量了要说明口径
                        if (state.photos.size >= 100) {
                            Spacer(Modifier.height(10.dp))
                            Text(
                                "仅显示最近 100 条",
                                style = MaterialTheme.typography.bodySmall,
                                color = tokens.ink3,
                            )
                        }
                        // 变更日志后端只保留最近 50 条（person_change_log 截断），一并说明口径
                        if (person.changes.size >= 50) {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                "档案变更后端仅保留最近 50 条",
                                style = MaterialTheme.typography.bodySmall,
                                color = tokens.ink3,
                            )
                        }
                    }
                }

                SectionCard(title = "基本信息") {
                    InfoRows(
                        InfoEntry("身份证号", person.idCard),
                        // 电话行直接点按拨号（值渲染成品牌色）：底部操作栏撤掉后，
                        // 这一行就是「打电话」的入口——走访时给人打电话是高频动作，
                        // 不该为它再翻一屏。两条电话都接 dial，空值不可点
                        InfoEntry("本人电话", person.phone, onClick = {
                            person.phone?.let { context.dial(it) }
                        }),
                        InfoEntry("备用电话", person.phoneBackup, onClick = {
                            person.phoneBackup?.let { context.dial(it) }
                        }),
                        // 「年龄」与「人员状态」两行已删：两者在名片上都有——
                        // 年龄在副标题（男 · 71 岁），状态是那枚胶囊（在册）。
                        // 同一个事实写两遍，除了让这张卡变长，还会制造"哪个才是准的"
                        // 的疑问：状态一行写的是后端原值「正常」，胶囊写的是报数用的
                        //「在册」，两种叫法并排放，读的人会以为是两件事。
                        InfoEntry("出生日期", person.birthDate),
                        InfoEntry("人员编号", person.personNo),
                        dense = true
                    )
                }

                // 退役与优抚（v2.10.0）：入伍/退伍时间与系统内身份类别。
                // 只在三项里至少有一项有值时才出卡——跟残疾档案、备注同一原则：
                // 整张卡都是「未登记」等于用三行告诉看的人「这里没有信息」。
                // 有值的项直接看得到，缺的项显示「未登记」，一眼知道还差哪项没录。
                val hasVeteranInfo = !person.enlistDate.isNullOrBlank() ||
                    !person.dischargeDate.isNullOrBlank() ||
                    !person.preferentialIdentity.isNullOrBlank()
                if (hasVeteranInfo) {
                    SectionCard(title = "退役与优抚") {
                        InfoRows(
                            InfoEntry("入伍时间", PersonText.month(person.enlistDate)),
                            InfoEntry("退伍时间", PersonText.month(person.dischargeDate)),
                            InfoEntry("系统内身份类别", PersonText.preferential(person.preferentialIdentity)),
                            dense = true
                        )
                    }
                }

                SectionCard(title = "户籍与居住") {
                    InfoRows(
                        InfoEntry("所属村庄", person.village),
                        InfoEntry("所属网格", person.gridName),
                        InfoEntry("户籍地址", person.hukouAddress),
                        InfoEntry("现居住地址", person.liveAddress),
                        dense = true
                    )
                }

                // 「与户主关系」只出现在家庭这一处。原先「户籍与居住」也重复列了一行，
                // 同一个值在两处出现，改了其中一个字段会让人怀疑另一个怎么没变。
                //
                // 同户成员（2026-11 加）：入户时站在门口最想知道的就是「这户还有谁」。
                // 以前要退出去按地址重新搜，或者凭记忆翻户籍地址——现在直接列在这里，
                // 点名字就切到那个人。只有自己一个人的户不展开，避免一行废话。
                val family = state.family
                val household = family?.members.orEmpty()
                SectionCard(title = if (household.size > 1) "家庭（${household.size} 人）" else "家庭") {
                    InfoRows(
                        InfoEntry("所属家庭", person.familyName),
                        InfoEntry("与户主关系", PersonText.relation(person.relation)),
                        dense = true
                    )
                    if (household.size > 1) {
                        AppDivider(Modifier.padding(vertical = 10.dp))
                        Text(
                            "同户成员",
                            style = MaterialTheme.typography.bodySmall,
                            color = tokens.ink3,
                            modifier = Modifier.padding(bottom = 2.dp),
                        )
                        household.forEach { member ->
                            HouseholdRow(
                                member = member,
                                isSelf = member.person.id == person.id,
                                onClick = { onOpenPerson(member.person.id) },
                            )
                        }
                    }
                }

                // 「重点人群」这一块 2026-10 按需求整块删掉：
                // 人员详情是「核对这个人是谁」的页面，重点人群是按人群看名单的入口，
                // 两件事混在一起会让详情页变长、也让网格员在核人时分心。
                // 标签本身没丢——顶部身份区仍会展示标签胶囊，重点人群名单在
                // 工作台对应入口进入；要调整标签走「编辑」。

                person.disability?.let { d ->
                    SectionCard(title = "残疾档案") {
                        InfoRows(
                            InfoEntry("残疾类别", d.type),
                            InfoEntry("残疾等级", d.levelLabel ?: d.level),
                            InfoEntry("残疾证号", d.card),
                            InfoEntry("监护人", d.guardianName),
                            // 监护人电话同样可点按拨号
                            InfoEntry("监护人电话", d.guardianPhone, onClick = {
                                d.guardianPhone?.let { context.dial(it) }
                            }),
                            InfoEntry("备注", d.remark),
                            dense = true
                        )
                    }
                }

                // 备注只在有内容时出现：空备注摆一张「—」的卡，等于用 80dp 告诉
                // 看的人「这里没有信息」——而详情页的长短正是这次要压的东西
                person.remark?.takeIf { it.isNotBlank() }?.let { remark ->
                    SectionCard(title = "备注") {
                        Text(remark, style = MaterialTheme.typography.bodyLarge)
                    }
                }

                // 低频分组（设计稿 M4）：服务台账 + 变更记录并成**一张卡的两条折叠行**，
                // 默认收起。两者各自原本都是一张完整白卡（标题行 + 内边距 + 间距），
                // 而它们合起来只有「偶尔查一个银行账号 / 看看最近改了什么」这一种用途。
                // 压成两条 44dp 的行后，这一页从三屏变两屏，且标题里写清里面有什么，
                // 要查的人一眼知道展开哪一条。
                // 展开状态用 `remember` 放在本屏：离开再回来复位成收起（设计稿明确要求
                // 折叠状态不跨页面记忆——记住上次展开了什么只会让下次多一次「收起」）。
                var ledgerOpen by remember { mutableStateOf(false) }
                var changesOpen by remember { mutableStateOf(false) }
                if (person.changes.isNotEmpty() || person.bankAccount != null ||
                    person.subsidyAmount != null || person.familyCondition != null ||
                    person.healthAssessment != null
                ) {
                    Surface(
                        color = MaterialTheme.colorScheme.surface,
                        shape = RoundedCornerShape(AppShapes.card),
                        border = BorderStroke(1.dp, tokens.line2),
                        shadowElevation = AppShapes.cardElevation,
                        tonalElevation = 0.dp,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                            CollapsibleRow(
                                title = "服务台账",
                                summary = "银行账号 · 补贴 · 健康评估",
                                expanded = ledgerOpen,
                                onToggle = { ledgerOpen = !ledgerOpen },
                            ) {
                                InfoRows(
                                    InfoEntry("银行账号", person.bankAccount),
                                    InfoEntry("月补贴金额", person.subsidyAmount?.let { "$it 元/月" }),
                                    InfoEntry("家庭情况", person.familyCondition),
                                    InfoEntry("健康评估", person.healthAssessment),
                                    dense = true
                                )
                            }
                            if (person.changes.isNotEmpty()) {
                                AppDivider(Modifier.padding(start = 11.dp))
                                CollapsibleRow(
                                    title = "变更记录",
                                    summary = "最近 ${person.changes.size} 条",
                                    expanded = changesOpen,
                                    onToggle = { changesOpen = !changesOpen },
                                ) {
                                    person.changes.forEach { change ->
                                        Column(Modifier.padding(vertical = 6.dp)) {
                                            Text(
                                                "${change.fieldName ?: "字段"}：${change.oldValue ?: "空"} → ${change.newValue ?: "空"}",
                                                style = MaterialTheme.typography.bodyMedium,
                                            )
                                            Text(
                                                listOfNotNull(
                                                    change.changeType,
                                                    change.reason,
                                                    change.createdAt,
                                                ).joinToString(" · "),
                                                style = MaterialTheme.typography.bodySmall,
                                                color = tokens.ink3,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                Text(
                    "数据来源：${person.dataSource ?: "—"}　更新时间：${person.updatedAt ?: "—"}",
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.ink3,
                )
                // 末尾不再放按钮：编辑在标题栏。这里留一口气的余量就够
                Spacer(Modifier.height(16.dp))
            }
        }
    }

    state.viewing?.let { photo ->
        PhotoViewerDialog(
            photo = photo,
            onDismiss = { vm.view(null) },
            onDelete = { vm.removePhoto(photo) },
        )
    }
}

/** 放大查看时的解码上限（像素）。按 1440 解一张图最多约 8MB 位图，看清原图足够了 */
private const val VIEWER_MAX_PX = 1440

/**
 * 单张照片的加载状态。
 *
 * 修复前只有「文件有没有拿到」两态：拿不到（null）就一直转圈。于是一张永远下不来的
 * 照片会让那一格永远转圈，用户看到的是「整个页面卡住了」；而真正让页面卡住的是
 * 下载跑在主线程上（见 FileRepository.imageFile 的注释）。有了失败态，至少
 * 「下不来」和「还在下」在界面上是两件事，重试也才有个落点。
 */
private sealed interface PhotoLoadState {
    data object Loading : PhotoLoadState
    data object Failed : PhotoLoadState
    data class Ready(val file: File) : PhotoLoadState
}

/**
 * 取一张照片。取消要原样抛出：`runCatching` 会把 CancellationException 也吞掉，
 * 那会让「滑走这一屏」变成一次假的加载失败。
 */
private suspend fun loadPhoto(files: FileRepository, id: Int): PhotoLoadState =
    try {
        PhotoLoadState.Ready(files.imageFile(id))
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        PhotoLoadState.Failed
    }

/**
 * 现场照片缩略图。
 *
 * 图片接口要 Bearer 头，把 URL 直接丢给图片控件那种做法必然 401，
 * 所以必须先由 FileRepository 取回并落到本地缓存文件，再交给 Coil 渲染
 * （见 FileRepository.imageFile）。取不到就显示一块可点按重试的占位底，
 * 不让整张卡片因为一张图而整块空掉，也不让它一直转圈假装还在加载。
 */
@Composable
private fun PhotoThumb(photo: FileDto, onClick: () -> Unit) {
    val files = LocalAppContainer.current.fileRepository
    val tokens = AppTheme.tokens
    // 点一下失败态就加一次，produceState 以它为 key 重跑
    var retry by remember(photo.id) { mutableIntStateOf(0) }
    val load by produceState<PhotoLoadState>(PhotoLoadState.Loading, photo.id, retry) {
        value = PhotoLoadState.Loading
        value = loadPhoto(files, photo.id)
    }
    Surface(
        color = tokens.quiet,
        shape = RoundedCornerShape(AppShapes.card),
        shadowElevation = AppShapes.cardElevation,
        tonalElevation = 0.dp,
        modifier = Modifier
            // 80×56 的横档（设计稿 S4 是 50dp 高的一行横排）：
            // 旧版 84×84 的正方形一屏放不下几张，横档一行能排 4 个，
            // 高度也压下去一半——而缩略图的作用是「认出是哪张」，不是看细节
            .width(80.dp)
            .height(56.dp)
            .clickableNoRipple {
                when (load) {
                    is PhotoLoadState.Ready -> onClick()
                    PhotoLoadState.Failed -> retry++
                    PhotoLoadState.Loading -> Unit
                }
            },
    ) {
        when (val current = load) {
            is PhotoLoadState.Ready -> AsyncImage(
                model = current.file,
                contentDescription = photo.fileName,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )

            PhotoLoadState.Failed -> Column(
                modifier = Modifier.fillMaxSize(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Icon(
                    Icons.Filled.Refresh,
                    contentDescription = null,
                    tint = tokens.ink3,
                    modifier = Modifier.size(20.dp),
                )
                Spacer(Modifier.height(4.dp))
                Text("点按重试", style = MaterialTheme.typography.bodySmall, color = tokens.ink3)
            }

            PhotoLoadState.Loading -> Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.fillMaxSize(),
            ) {
                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
            }
        }
    }
}

/**
 * 现场照片的说明文字：**拍摄时间优先**，没有才说上传时间。
 *
 * 后端 `file.ts` 已经把 DATETIME 按北京时间格式化成朴素文本下发，
 * 所以这里**直接显示原串**、不再做一次解析。以前服务端给的是 UTC 的 ISO 串
 * （13:00 拍的照片是 `2026-10-16T05:00:00.000Z`），谁在客户端随意一截就是 05:00，
 * 「刚拍的照片显示成八小时前」就是这么来的：把换算放在两处，一定会有一处算错。
 *
 * 离线补传的照片，两者能差好几天——标明是哪一个，看的人才知道该信哪个。
 */
private fun photoTimeLabel(photo: FileDto): String? =
    when {
        !photo.capturedAt.isNullOrBlank() -> "拍摄 ${photo.capturedAt}"
        !photo.createdAt.isNullOrBlank() -> "上传 ${photo.createdAt}"
        else -> null
    }

/**
 * 走访时间线的两类条目：同一天的一批照片（N 张横排），或一条档案变更。
 *
 * sortKey 放在接口上而不是各子类里：合并排序时（sortedByDescending）
 * 需要对混合列表按同一字段比较，Kotlin 的类型推断不会跨子类找同名属性。
 * sortKey 是后端格式化好的北京时间文本，**不做任何客户端换算**——
 * 降序排序直接比字符串即可（同格式文本的字典序就是时间序），
 * 这条纪律与 photoTimeLabel 的注释一致：换算放两处必错一处。
 */
private sealed interface WalkEntry {
    val sortKey: String

    /** 同一天的一批照片，横排缩略图 */
    data class Photos(
        val timeLabel: String?,
        override val sortKey: String,
        val photos: List<FileDto>,
    ) : WalkEntry

    /** 一条档案变更（person_change_log 最近 50 条之一） */
    data class Change(val change: PersonChangeDto, override val sortKey: String) : WalkEntry
}

/** 一天的走访痕迹（日期 key：yyyy-MM-dd） */
private data class WalkDay(val dateKey: String, val entries: List<WalkEntry>)

/**
 * 照片 + 档案变更按天合并，天与天、天与条目均按时间倒序。
 *
 * - 照片的分组时间取「拍摄优先、上传兜底」（离线补传的照片两者可能差好几天，
 *   与 photoTimeLabel 的口径一致）；列表本身已是拍摄时间倒序
 *   （file.ts：COALESCE(captured_at, created_at) DESC），按出现顺序分桶即可。
 * - 没有任何时间可依的照片/变更直接跳过：宁少一条也不放一条没日没期的悬空记录。
 */
private fun buildWalkTimeline(photos: List<FileDto>, changes: List<PersonChangeDto>): List<WalkDay> {
    val photoBuckets = LinkedHashMap<String, MutableList<Pair<String, FileDto>>>()
    photos.forEach { photo ->
        val raw = photo.capturedAt?.takeIf { it.isNotBlank() }
            ?: photo.createdAt?.takeIf { it.isNotBlank() }
            ?: return@forEach
        photoBuckets.getOrPut(raw.take(10)) { mutableListOf() }.add(raw to photo)
    }
    val changeBuckets = LinkedHashMap<String, MutableList<Pair<String, PersonChangeDto>>>()
    changes.forEach { change ->
        val raw = change.createdAt?.takeIf { it.isNotBlank() } ?: return@forEach
        changeBuckets.getOrPut(raw.take(10)) { mutableListOf() }.add(raw to change)
    }
    val dayKeys = LinkedHashSet<String>()
    dayKeys.addAll(photoBuckets.keys)
    dayKeys.addAll(changeBuckets.keys)
    return dayKeys.sortedDescending().map { day ->
        val entries = buildList {
            photoBuckets[day]?.let { bucket ->
                val sorted = bucket.sortedByDescending { it.first }
                // 「现场走访拍照 N 张 · 13:00」：取最新一张的时刻（HH:mm），
                // 解析不出（格式异常）就只写张数
                val latest = sorted.first().first
                add(
                    WalkEntry.Photos(
                        timeLabel = latest.takeIf { it.length >= 16 }?.drop(11)?.take(5),
                        sortKey = latest,
                        photos = sorted.map { it.second },
                    )
                )
            }
            changeBuckets[day]?.forEach { (raw, change) ->
                add(WalkEntry.Change(change, raw))
            }
        }.sortedByDescending { it.sortKey }
        WalkDay(day, entries)
    }
}

/** 日期头文案：2026-10-16 → 10月16日；格式异常时原样返回，不让脏数据炸掉整卡 */
private fun walkDayLabel(dateKey: String): String {
    val parts = dateKey.split("-")
    if (parts.size != 3) return dateKey
    val month = parts[1].toIntOrNull() ?: return dateKey
    val day = parts[2].toIntOrNull() ?: return dateKey
    return "${month}月${day}日"
}

/**
 * 档案变更类型 → 中文标签。后端 person_change_log 的 change_type 只有四种
 * （V001__init_schema.sql：CREATE/UPDATE/STATUS_CHANGE/TAG），
 * 未认识的值显示原串——宁可看到英文码也不显示「未知」误导人。
 */
private fun changeTypeLabel(type: String?): String = when (type) {
    "CREATE" -> "建档"
    "UPDATE" -> "修改"
    "STATUS_CHANGE" -> "状态变更"
    "TAG" -> "标签"
    else -> type ?: "变更"
}

/**
 * 变更类型 → 胶囊底色。
 *
 * 建档给绿（户里多了一条记录，通常是好事）、状态变更给琥珀（迁出/死亡这类
 * 回访时要留意的）、其余中性灰。分色不是为了好看：一条时间线里几十行变更，
 * 靠颜色能一眼分出「这次动的是性质还是细节」，不必逐行读四个汉字。
 */
private fun changeTypeColor(type: String?, tokens: AppTokens): Color = when (type) {
    "CREATE" -> tokens.green
    "STATUS_CHANGE" -> tokens.amber
    else -> tokens.ink2
}

/**
 * 放大查看，并在这一屏直接删除。
 *
 * 「是不是拍错了、要不要留着」这个判断只有在看清原图之后才做得出来——
 * 让人退出去再找删除按钮，等于把一次能完成的动作拆成两趟。
 * 不左右滑动：需求是「确认这张对不对」，不是当相册翻。
 */
@Composable
private fun PhotoViewerDialog(
    photo: FileDto,
    onDismiss: () -> Unit,
    onDelete: () -> Unit,
) {
    val files = LocalAppContainer.current.fileRepository
    val context = LocalContext.current
    val tokens = AppTheme.tokens
    var confirming by remember { mutableStateOf(false) }
    var retry by remember(photo.id) { mutableIntStateOf(0) }
    val load by produceState<PhotoLoadState>(PhotoLoadState.Loading, photo.id, retry) {
        value = PhotoLoadState.Loading
        value = loadPhoto(files, photo.id)
    }
    androidx.compose.ui.window.Dialog(onDismissRequest = onDismiss) {
        Surface(shape = RoundedCornerShape(AppShapes.card), color = MaterialTheme.colorScheme.surface) {
            Column(Modifier.padding(12.dp)) {
                when (val current = load) {
                    is PhotoLoadState.Ready -> AsyncImage(
                        model = ImageRequest.Builder(context)
                            .data(current.file)
                            // 显式限一个解码上限：Dialog 里的约束一旦是「无界」，
                            // Coil 会按原图解码，一张 12MP 的现场照片就是 48MB 位图，
                            // 内存不够时就是一次闪退
                            .size(VIEWER_MAX_PX)
                            .build(),
                        contentDescription = photo.fileName,
                        contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 420.dp),
                    )

                    PhotoLoadState.Failed -> Box(
                        Modifier.fillMaxWidth().height(200.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(
                                "照片加载失败",
                                style = MaterialTheme.typography.bodyMedium,
                                color = tokens.ink3,
                            )
                            TextButton(onClick = { retry++ }) { Text("重试") }
                        }
                    }

                    PhotoLoadState.Loading -> Box(
                        Modifier.fillMaxWidth().height(200.dp),
                        contentAlignment = Alignment.Center,
                    ) { CircularProgressIndicator() }
                }
                Spacer(Modifier.height(8.dp))
                // 文件名就是「拍照时间-谁-编号」（后端按拍照时间生成），
                // 放在这里刚好当作这张照片的说明
                Text(
                    photo.fileName ?: "现场照片",
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.ink3,
                )
                photoTimeLabel(photo)?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = tokens.ink3)
                }
                Spacer(Modifier.height(6.dp))
                if (confirming) {
                    // 二次确认必须说清「不可恢复」：后端删库记录的同时会删掉物理文件，
                    // 删完既不能在界面上找回，也没有回收站
                    Text(
                        "删除后无法恢复，确定要删除这张现场照片？",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    if (confirming) {
                        TextButton(onClick = { confirming = false }) { Text("取消") }
                        Spacer(Modifier.width(8.dp))
                        TextButton(onClick = onDelete) {
                            Text("确认删除", color = MaterialTheme.colorScheme.error)
                        }
                    } else {
                        TextButton(onClick = { confirming = true }) {
                            Text("删除", color = MaterialTheme.colorScheme.error)
                        }
                        Spacer(Modifier.width(8.dp))
                        TextButton(onClick = onDismiss) { Text("关闭") }
                    }
                }
            }
        }
    }
}

/** 状态徽标：在册给绿色，迁出/死亡给中性或红色——一眼能看出这个人还算不算在册数里 */
@Composable
private fun statusTag(status: String): Pair<String, androidx.compose.ui.graphics.Color> {
    val tokens = AppTheme.tokens
    return when (status) {
        "NORMAL", "MOVED_IN" -> "在册" to tokens.green
        "DEAD" -> "已死亡" to tokens.red
        else -> "已迁出" to tokens.ink3
    }
}

/**
 * 同户成员一行。
 *
 * 本人那一行**不可点**（点了就是原地重进一个详情页，白涨一层返回栈），
 * 但仍要显示——它交代了「我在这一户里是谁的什么人」，
 * 少了它，剩下的人就不知道跟谁对应。
 *
 * 副行写「性别 · 年龄 · 在册状态」而不是身份证：入户核对时先看是不是那个老太太，
 * 号码是下一步的事（详情点进去就有完整号码）。
 */
@Composable
private fun HouseholdRow(
    member: FamilyMemberDto,
    isSelf: Boolean,
    onClick: () -> Unit,
) {
    val tokens = AppTheme.tokens
    val p = member.person
    val age = DateText.ageOf(p.birthDate)
    val (statusLabel, statusColor) = statusTag(p.status)
    val sub = listOfNotNull(
        PersonText.gender(p.gender).takeIf { it.isNotBlank() },
        age?.let { "$it 岁" },
    ).joinToString(" · ")

    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(AppShapes.control))
            .clickableNoRipple(!isSelf, onClick)
            .padding(vertical = 8.dp, horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    p.name,
                    style = MaterialTheme.typography.bodyLarge,
                    fontWeight = if (isSelf) FontWeight.SemiBold else FontWeight.Normal,
                )
                Spacer(Modifier.width(6.dp))
                Text(
                    PersonText.relation(member.relation),
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.ink2,
                )
                if (member.isHouseholder) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        "户主",
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.brandStrong,
                        modifier = Modifier
                            .background(tokens.brandLight, RoundedCornerShape(AppShapes.chip))
                            .padding(horizontal = 6.dp, vertical = 1.dp),
                    )
                }
                if (isSelf) {
                    Spacer(Modifier.width(6.dp))
                    Text("本人", style = MaterialTheme.typography.bodySmall, color = tokens.ink3)
                }
            }
            Text(
                listOf(sub, statusLabel).filter { it.isNotBlank() }.joinToString(" · "),
                style = MaterialTheme.typography.bodySmall,
                color = statusColor,
            )
        }
        if (!isSelf) {
            Icon(
                Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = null,
                tint = tokens.ink3,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}
