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
 * 重点人群专页的状态。
 *
 * 为什么要有独立页面：工作台旧入口每点一类都要「往 PersonFilterBus 里塞条件 →
 * 跳人员列表」，筛选条件是一次性消费的，而列表页还要为这种一次性条件显示一条
 * 醒目的待清理提示条。专页直接把「哪一类」变成页面的入参，列表页不必知道重点人群。
 *
 * 页面内不再放分类切换：工作台首页已经把全部类别摆成带人数的卡片，进专页再横滑
 * 一遍等于同一份分类表画两次，还挤掉首屏名单行数。分类由入口决定
 * （`Routes.keyGroups(group.code)`），想换类回工作台。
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
    /**
     * 工作台带过来的目标分类 code。
     *
     * 页面内没有分类可点，所以这里**不做「空则选第一类」的兜底**：那会让用户
     * 明明没要求看任何一类，却看到「低保对象」的名单，还会误以为筛选生效了。
     * 解析不出来就落到空态，把原因说清楚。
     */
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
                // 只认工作台点的那一类。找不到就留在空态——不再退化成「选第一类」，
                // 那等于把用户没要求的人群当成他要看的。
                if (!bootstrapped) {
                    bootstrapped = true
                    val target = _state.value.groups.firstOrNull { it.code == initialGroup }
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
     * 选中分类并拉名单（由入口决定，页面内不再有切换入口；重试也走这里）。
     * 解析不出筛选条件（标签字典缺失）时只提示、不切换——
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
 * 重点人群专页：只展示工作台点进来的那一类人群，不再自带分类切换。
 *
 * 早期版本在列表上方常驻一排分类 chips，想着一类看完直接横向切下一类。实际用下来
 * 这排 chips 是多余的：工作台首页已经把全部重点人群类别摆成卡片（带人数），
 * 干部本来就是「在首页看哪类人多 → 点进去看名单」的动线；进到专页再横滑一遍，
 * 等于同一份分类表在两处各画一次，还挤掉了首屏能看到的名单行数。
 * 现在分类由入口决定（`Routes.keyGroups(group.code)`），想换类回工作台。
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
                val selected = state.selected
                if (selected == null) {
                    // 页面里已经没有分类 chips 可点了：这一屏只认工作台点进来的那一类。
                    // 解析不出目标分类（工作台没传分类、或标签字典还没同步）时，只能把原因
                    // 说清楚——再显示「请选择上方分类」就是骗人的，上方已经没有分类了。
                    val hint = state.resolveHint
                    EmptyBox(
                        message = hint ?: KeyGroupText.NO_GROUP,
                        description = if (hint != null) KeyGroupText.RESOLVE_HINT_DESC else null,
                    )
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
