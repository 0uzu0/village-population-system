package com.village.population.ui.screens.keygroup

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.village.population.data.remote.dto.PersonDto
import com.village.population.data.remote.dto.QuickGroupDto
import com.village.population.data.repository.FocusGroupQuery
import com.village.population.data.repository.MetaRepository
import com.village.population.data.repository.PersonQuery
import com.village.population.data.repository.PersonRepository
import com.village.population.ui.components.AppChip
import com.village.population.ui.components.AppDivider
import com.village.population.ui.components.AppTopBar
import com.village.population.ui.components.EmptyBox
import com.village.population.ui.components.ErrorBox
import com.village.population.ui.components.LoadingBox
import com.village.population.ui.components.OfflineBanner
import com.village.population.ui.components.TagPill
import com.village.population.ui.components.clickableNoRipple
import com.village.population.ui.components.parseHexColor
import com.village.population.ui.containerViewModel
import com.village.population.ui.theme.AppShapes
import com.village.population.ui.theme.AppTheme
import com.village.population.util.DateText
import com.village.population.util.KeyGroupText
import com.village.population.util.toUserMessage
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * 重点人群专页。
 *
 * 为什么不再跳「人员列表 + 预置筛选」而要一个独立页面：工作台旧入口
 * （GrowRow）每点一类都要「往 PersonFilterBus 里塞条件 → 跳列表页」，
 * 筛选条件是一次性消费的，看完全体想再看「低保对象」得回工作台重新点。
 * 专页把分类 chips 常驻在列表上方，一类看完横向切换下一类，不用折返；
 * 分类汇总卡直接来自后端 GET /key-groups/quick，人数与工作台同一口径。
 *
 * 下钻条件沿用 [FocusGroupQuery]：年龄类按 minAge/maxAge、身份类按
 * tagCodes（ANY 并集）——这条规则有单元测试盯着（FocusGroupQueryTest），
 * 页面不重新实现第二遍。
 */
data class KeyGroupUiState(
    val groups: List<QuickGroupDto> = emptyList(),
    /** 标签字典：身份类族群要用 tagCodes 反查标签 id，没字典就点不了身份类 */
    val tagsLoaded: Boolean = false,
    val loadingGroups: Boolean = true,
    val groupsError: String? = null,
    /** 当前选中的分类；null = 分类还没就绪 */
    val selected: QuickGroupDto? = null,
    val query: PersonQuery? = null,
    /** 身份类解析失败时的提示（标签字典缺失），比静默不动强 */
    val resolveHint: String? = null,
    val list: List<PersonDto> = emptyList(),
    val total: Int = 0,
    val loading: Boolean = false,
    val loadingMore: Boolean = false,
    val error: String? = null,
    val fromCache: Boolean = false,
    val savedAt: Long = 0L,
) {
    val hasMore: Boolean get() = list.size < total
}

class KeyGroupViewModel(
    private val repo: PersonRepository,
    private val meta: MetaRepository,
    /** 工作台带过来的预选分类 code；空则选第一类 */
    private val initialGroup: String?,
) : ViewModel() {

    private val _state = MutableStateFlow(KeyGroupUiState())
    val state: StateFlow<KeyGroupUiState> = _state.asStateFlow()

    private var tags: List<com.village.population.data.remote.dto.TagDto> = emptyList()
    /** 记住是否已按 initialGroup 自动选过，避免 recompose 重复触发 */
    private var bootstrapped = false

    init {
        bootstrap()
    }

    /**
     * 先取分类卡 + 标签字典，两样都到了再落到具体分类。
     * quickGroups/personTags 都带缓存兜底：断网也能进页面看到分类人数。
     */
    private fun bootstrap() {
        viewModelScope.launch {
            try {
                val groups = meta.quickGroups()
                tags = meta.personTags().value
                _state.update {
                    it.copy(
                        groups = groups.value,
                        tagsLoaded = true,
                        loadingGroups = false,
                        groupsError = null,
                        fromCache = groups.fromCache,
                        savedAt = groups.savedAt,
                    )
                }
                // 自动选中：优先工作台点的那类，否则选第一类
                if (!bootstrapped) {
                    bootstrapped = true
                    val target = _state.value.groups.firstOrNull { it.code == initialGroup }
                        ?: _state.value.groups.firstOrNull()
                    if (target != null) selectGroup(target)
                }
            } catch (e: Exception) {
                _state.update {
                    it.copy(loadingGroups = false, groupsError = e.toUserMessage())
                }
            }
        }
    }

    fun retryGroups() {
        _state.update { it.copy(loadingGroups = true, groupsError = null) }
        bootstrap()
    }

    /**
     * 切换分类。解析不出筛选条件（标签字典缺失）时只提示、不切换——
     * 绝不能退化成「不加筛选的全员名单」，那会把「低保对象 62 人」
     * 点成 1200 人的全村名单（见 FocusGroupQuery 的注释）。
     */
    fun selectGroup(group: QuickGroupDto) {
        // 「能不能下钻」的判定与行内提示统一走 KeyGroupText：卡片上的数字来自
        // group.count，下钻却要先把标签名解析成 id，两处各判一次迟早会分叉
        if (!KeyGroupText.canDrillDown(group, tags)) {
            _state.update {
                it.copy(
                    resolveHint = KeyGroupText.drillDownHint(group),
                    selected = null,
                    query = null,
                    list = emptyList(),
                    total = 0,
                    error = null,
                )
            }
            return
        }
        val query = FocusGroupQuery.build(group, tags) ?: return
        _state.update {
            it.copy(
                selected = group,
                resolveHint = null,
                query = query,
                list = emptyList(),
                total = 0,
                error = null,
                loading = true,
            )
        }
        load()
    }

    fun loadMore() {
        val current = _state.value
        val query = current.query ?: return
        if (current.loading || current.loadingMore || !current.hasMore) return
        _state.update { it.copy(query = query.copy(page = query.page + 1), loadingMore = true) }
        load(append = true)
    }

    private fun load(append: Boolean = false) {
        val query = _state.value.query ?: return
        viewModelScope.launch {
            try {
                val page = repo.list(query)
                _state.update {
                    it.copy(
                        list = if (append) it.list + page.value.list else page.value.list,
                        total = page.value.total,
                        loading = false,
                        loadingMore = false,
                        error = null,
                        fromCache = page.fromCache,
                        savedAt = page.savedAt,
                    )
                }
            } catch (e: Exception) {
                _state.update {
                    it.copy(
                        loading = false,
                        loadingMore = false,
                        // 追加页失败保留已有列表，首屏失败才显示错误
                        error = if (append) null else e.toUserMessage(),
                    )
                }
            }
        }
    }
}

/**
 * 重点人群专页：顶部横滚分类 chips + 当前分类下的人员列表。
 *
 * 与人员列表同一套卡片样式与分页写法（见 PersonListScreen.PersonRow /
 * LaunchedEffect(state.list.size) 触发加载更多），保证两处翻页手感一致。
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun KeyGroupScreen(
    initialGroup: String?,
    onBack: () -> Unit,
    onOpenPerson: (Int) -> Unit,
) {
    val tokens = AppTheme.tokens
    val vm = containerViewModel { KeyGroupViewModel(it.personRepository, it.metaRepository, initialGroup) }
    val state by vm.state.collectAsState()

    Column(Modifier.fillMaxSize()) {
        AppTopBar(title = "重点人群", onBack = onBack)
        if (state.fromCache) {
            // 离线兜底提示：savedAt 是毫秒时间戳，formatDateTime 转成本地可读时间
            OfflineBanner(text = "离线数据 · 最后同步于 ${DateText.formatDateTime(state.savedAt)}")
        }
        when {
            state.loadingGroups -> LoadingBox()
            state.groupsError != null -> ErrorBox(
                message = state.groupsError ?: "加载失败",
                onRetry = { vm.retryGroups() },
            )
            else -> {
                // 分类 chips：人数与工作台卡片同一口径（后端 quickGroups 给的 count）
                LazyRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                ) {
                    items(state.groups, key = { it.code }) { group ->
                        AppChip(
                            text = KeyGroupText.chipText(group),
                            selected = group.code == state.selected?.code,
                            onClick = { vm.selectGroup(group) },
                        )
                    }
                }
                state.resolveHint?.let { hint ->
                    OfflineBanner(text = hint)
                }
                val selected = state.selected
                if (selected == null) {
                    EmptyBox(message = KeyGroupText.NO_SELECTION)
                } else if (state.loading && state.list.isEmpty()) {
                    LoadingBox(text = KeyGroupText.loadingText(selected))
                } else if (state.error != null && state.list.isEmpty()) {
                    ErrorBox(
                        message = state.error ?: "加载失败",
                        onRetry = { vm.selectGroup(selected) },
                    )
                } else if (state.list.isEmpty()) {
                    EmptyBox(
                        message = KeyGroupText.emptyMessage(selected),
                        description = KeyGroupText.EMPTY_DESCRIPTION,
                    )
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(start = 14.dp, end = 14.dp, top = 4.dp, bottom = 20.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        item(key = "header") {
                            Text(
                                KeyGroupText.headerText(selected, state.total),
                                style = MaterialTheme.typography.bodySmall,
                                color = tokens.ink3,
                            )
                        }
                        items(state.list, key = { "p${it.id}" }) { person ->
                            KeyPersonRow(person = person, onClick = { onOpenPerson(person.id) })
                        }
                        // 与 PersonListScreen.kt:497 同一套分页写法：列表末尾触发下一页
                        item(key = "footer") {
                            if (state.loadingMore) {
                                Row(
                                    Modifier.fillMaxWidth().padding(vertical = 12.dp),
                                    horizontalArrangement = Arrangement.Center,
                                ) {
                                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                                }
                            } else if (!state.hasMore) {
                                Text(
                                    KeyGroupText.ALL_LOADED,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = tokens.ink3,
                                    modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp),
                                    textAlign = TextAlign.Center,
                                )
                            }
                        }
                    }
                    LaunchedEffect(state.list.size) { vm.loadMore() }
                }
            }
        }
    }
}

/**
 * 人员行：样式照抄 PersonListScreen.PersonRow（44dp 头像圆牌 + 姓名·性别年龄 +
 * 证件号·电话 + 标签胶囊）。
 *
 * 第二行放电话而不是村庄：重点人群名单现场最主要的事是打电话约走访，
 * /key-groups/query 也把 phone 直接下发了；号码缺失时退回现居住地址。
 * 证件号保留完整号——这一页同样是拿着手机对着人核身份的。
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun KeyPersonRow(person: PersonDto, onClick: () -> Unit) {
    val tokens = AppTheme.tokens
    Surface(
        color = MaterialTheme.colorScheme.surface,
        shape = RoundedCornerShape(AppShapes.card),
        shadowElevation = AppShapes.cardElevation,
        tonalElevation = 0.dp,
        modifier = Modifier.fillMaxWidth().clickableNoRipple(true, onClick),
    ) {
        Row(
            Modifier.padding(horizontal = 14.dp, vertical = 13.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier
                    .size(44.dp)
                    .background(tokens.brandLight, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    person.name.take(1),
                    style = MaterialTheme.typography.bodyMedium.copy(fontSize = 17.sp),
                    fontWeight = FontWeight.Bold,
                    color = tokens.brandStrong,
                )
            }
            Spacer(Modifier.width(11.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        person.name,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Bold,
                        color = tokens.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        KeyGroupText.genderAgeText(person),
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.ink3,
                        maxLines = 1,
                    )
                }
                Spacer(Modifier.height(3.dp))
                Text(
                    KeyGroupText.idLine(person),
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.ink2,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (person.tags.isNotEmpty()) {
                    Spacer(Modifier.height(6.dp))
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        KeyGroupText.visibleTags(person.tags).forEach { tag ->
                            TagPill(tag.name, parseHexColor(tag.color, tokens.brand))
                        }
                        KeyGroupText.overflowTagText(person.tags)?.let { more ->
                            TagPill(more, tokens.ink3)
                        }
                    }
                }
            }
        }
    }
}
