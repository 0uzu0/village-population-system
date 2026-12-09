package com.village.population.ui.screens.person

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.SearchOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.FloatingActionButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.village.population.data.remote.dto.PersonDto
import com.village.population.data.remote.dto.TagDto
import com.village.population.data.remote.dto.VillageDto
import com.village.population.data.repository.PersonQuery
import com.village.population.data.repository.PersonRepository
import com.village.population.ui.LocalAppContainer
import com.village.population.ui.PendingFilter
import com.village.population.ui.components.AppChip
import com.village.population.ui.components.AppTopBar
import com.village.population.ui.components.EmptyBox
import com.village.population.ui.components.ErrorBox
import com.village.population.ui.components.InlineSearchField
import com.village.population.ui.components.MetaTextStyle
import com.village.population.ui.components.OfflineBanner
import com.village.population.ui.components.PersonListSkeleton
import com.village.population.ui.components.SearchField
import com.village.population.ui.components.SyncStatusBar
import com.village.population.ui.components.TagPill
import com.village.population.ui.components.tabular
import com.village.population.ui.components.clickableNoRipple
import com.village.population.ui.components.parseHexColor
import com.village.population.ui.theme.AppShapes
import com.village.population.ui.theme.AppTheme
import com.village.population.util.DateText
import com.village.population.util.PersonTagText
import com.village.population.util.toUserMessage
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class PersonListUiState(
    val query: PersonQuery = PersonQuery(),
    val list: List<PersonDto> = emptyList(),
    val total: Int = 0,
    val loading: Boolean = false,
    val loadingMore: Boolean = false,
    val error: String? = null,
    val fromCache: Boolean = false,
    val savedAt: Long = 0L,
    val villages: List<VillageDto> = emptyList(),
    /**
     * 人员标签字典（本机缓存优先）。
     *
     * 空着是**正常状态**，不是错误：新装或从没联网的机子上就是空的，
     * 此时标签筛选 chip 点开是空列表（弹窗里有说明文案），列表本身照常可用。
     */
    val tagOptions: List<TagDto> = emptyList(),
    /** 从工作台某个重点人群跳过来时记下来源名称，列表上要显示，见下方说明 */
    val filterLabel: String? = null,
) {
    val hasMore: Boolean get() = list.size < total

    /**
     * 用户是否真的加过筛选（决定要不要露出「重置」）。
     *
     * 特意**不算 activeOnly**：它默认就是 true，把它算进来的话「重置」会永远显示，
     * 而按下去什么都不会变——那种按钮只会让人误以为列表已经被筛过了。
     */
    val hasUserFilter: Boolean
        get() = !query.activeOnly || query.village != null || query.keyword.isNotBlank() ||
            query.tagIds.isNotEmpty() || query.minAge != null || query.maxAge != null ||
            !query.gender.isNullOrBlank() || !query.status.isNullOrBlank() ||
            filterLabel != null

    /**
     * 当前状态筛选。三个可选值互相排斥，所以从 query 反推而不是另存一份状态——
     * 另存就会出现「查询条件改回来了、chip 还亮着」的不一致。
     */
    val statusFilter: StatusFilter
        get() = StatusFilter.entries.firstOrNull { it.status == query.status && it.activeOnly == query.activeOnly }
            ?: StatusFilter.ACTIVE
}

/**
 * 状态筛选：默认只看在册。
 *
 * 原来这里是一颗「仅看在册」开关，只能表达「在册 / 全部」两态；
 * 而现场真正要查的是「这个人是不是已经死了」「迁走到哪去了」——
 * 死亡与迁出是两种完全不同的去向，混在一个「全部」里查不出结论。
 */
enum class StatusFilter(val label: String, val status: String?, val activeOnly: Boolean) {
    ACTIVE("在册", null, true),
    DEAD("已死亡", "DEAD", true),
    MOVED_OUT("已迁出", "MOVED_OUT", true),
    ALL("全部状态", null, false),
}

class PersonListViewModel(
    private val repo: PersonRepository,
    private val meta: com.village.population.data.repository.MetaRepository,
) : ViewModel() {

    private val _state = MutableStateFlow(PersonListUiState())
    val state: StateFlow<PersonListUiState> = _state.asStateFlow()

    /**
     * 进入页面时应用外部传来的筛选（工作台点某个重点人群跳过来）。
     *
     * 必须把来源名称一起记住并显示：一个「只显示 62 人」的列表如果看不出是被筛过的，
     * 使用者会以为档案丢了人——尤其是从「低保对象 62 人」点进来的时候。
     */
    fun applyPendingFilter(pending: PendingFilter) {
        _state.update { it.copy(query = pending.query, filterLabel = pending.label) }
        load()
    }

    fun onKeyword(value: String) = _state.update { it.copy(query = it.query.copy(keyword = value, page = 1)) }

    fun search() = load()

    /**
     * 状态筛选。传 status 时后端以它为准、activeOnly 不再生效（这一点与 PC 端同一口径），
     * 所以「已死亡 / 已迁出」只需要设 status，「在册 / 全部」才动 activeOnly。
     */
    fun onStatus(filter: StatusFilter) {
        _state.update { it.copy(query = it.query.copy(status = filter.status, activeOnly = filter.activeOnly, page = 1)) }
        load()
    }

    fun onGender(value: String?) {
        _state.update { it.copy(query = it.query.copy(gender = value, page = 1)) }
        load()
    }

    /** 年龄段：minAge / maxAge 都是闭区间，且可以只给一边 */
    fun onAgeRange(minAge: Int?, maxAge: Int?) {
        _state.update { it.copy(query = it.query.copy(minAge = minAge, maxAge = maxAge, page = 1)) }
        load()
    }

    fun onVillage(value: String?) {
        _state.update { it.copy(query = it.query.copy(village = value, page = 1)) }
        load()
    }

    /** 只清掉「重点人群」这一路筛选，保留用户自己输的搜索词与村庄 */
    fun clearFocusFilter() {
        _state.update {
            it.copy(
                // tagMode 一起复位：只清 tagIds 会把 ALL 留在 query 里，
                // 下次再选标签时会莫名其妙变成「全部标签」
                query = it.query.copy(
                    tagIds = emptyList(),
                    tagMode = PersonTagText.MODE_ANY,
                    minAge = null,
                    maxAge = null,
                    page = 1,
                ),
                filterLabel = null,
            )
        }
        load()
    }

    /**
     * 应用标签筛选（多选）。
     *
     * 这里必须**清空 list 与 total**：筛选条件一换，旧列表一条都不作数。
     * 留着旧列表的话，骨架屏旁边会继续挂着上一个条件的「共 62 人」，
     * 而实际上这 62 人与新条件毫无关系——数字对不上人，比空着更误导。
     */
    fun applyTagFilter(ids: List<Int>, mode: String) {
        _state.update {
            it.copy(
                query = it.query.copy(
                    tagIds = ids,
                    // 只认 ALL，其余一律 ANY：与后端 personQuery.ts 的
                    // `q.tagMode === 'ALL' ? 'ALL' : 'ANY'` 同一口径
                    tagMode = if (mode == PersonTagText.MODE_ALL) PersonTagText.MODE_ALL else PersonTagText.MODE_ANY,
                    page = 1,
                ),
                list = emptyList(),
                total = 0,
            )
        }
        load()
    }

    fun clearFilters() {
        _state.update {
            // tagIds / tagMode 显式写一遍：PersonQuery() 的默认值恰好就是「空 + ANY」，
            // 但那是**碰巧**。将来默认值一改（比如默认带个「重点人群」），
            // 这里就会悄悄把标签筛选留着，而「重置」看上去已经清干净了。
            it.copy(
                query = PersonQuery(tagIds = emptyList(), tagMode = PersonTagText.MODE_ANY),
                filterLabel = null,
            )
        }
        load()
    }

    fun loadVillages() {
        viewModelScope.launch {
            runCatching { meta.villages().value }.onSuccess { villages ->
                _state.update { it.copy(villages = villages) }
            }
        }
    }

    /**
     * 拉人员标签字典（缓存优先：断网时回落到上次同步的结果）。
     *
     * 失败**静默**，不弹错误：标签只是可选的筛选维度，字典没同步过不该拦住查人。
     * 页面照常列人，只是那枚标签 chip 点开是空的（弹窗里会说明「本机还没有标签字典」）。
     * 这里若弹错误框，用户会以为整个档案页坏了——而它其实完全能用。
     */
    fun loadTags() {
        viewModelScope.launch {
            runCatching { meta.personTags().value }.onSuccess { tags ->
                _state.update { it.copy(tagOptions = tags) }
            }
        }
    }

    fun load(append: Boolean = false) {
        viewModelScope.launch {
            val current = _state.value
            _state.update {
                it.copy(
                    loading = !append,
                    loadingMore = append,
                    error = null,
                )
            }
            try {
                val page = repo.list(current.query)
                val merged = if (append) current.list + page.value.list else page.value.list
                _state.update {
                    it.copy(
                        list = merged,
                        total = page.value.total,
                        loading = false,
                        loadingMore = false,
                        fromCache = page.fromCache,
                        savedAt = page.savedAt,
                    )
                }
                // 名单太旧就顺手在后台刷新一遍，下次进村前不用记着手动点。
                // 首次下载不在此列（见 PersonRepository.refreshIndexIfStale 的说明）。
                if (!page.fromCache) refreshIndex()
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, loadingMore = false, error = e.toUserMessage()) }
            }
        }
    }

    /**
     * 静默刷新本地名单。
     *
     * 必须 runCatching 兜住：viewModelScope 没有 CoroutineExceptionHandler，
     * 这里一旦抛出（Auth 过期、服务端 5xx），整个 App 会直接进程级闪退。
     * 失败就算了——名单旧一天不影响查人，下次加载还会再试。
     */
    private fun refreshIndex() {
        viewModelScope.launch {
            runCatching { repo.refreshIndexIfStale() }
        }
    }

    fun loadMore() {
        val current = _state.value
        if (current.loading || current.loadingMore || !current.hasMore) return
        _state.update { it.copy(query = it.query.copy(page = it.query.page + 1)) }
        load(append = true)
    }

    /**
     * 首屏加载 / 从详情返回时的「原地刷新」。
     *
     * 原先这里一律走 `load()`：从人员详情按返回键回到列表，`LaunchedEffect(Unit)`
     * 会重新跑一遍，而 `load()` 是「清空并只取第 1 页」——列表被截回 20 条，
     * 用户翻了半天的位置连同滚动位置一起没了，观感就是「返回后永远回到第一个人」。
     *
     * 现在的语义分两种：
     *  · 列表还空着（首次进入 / 换了筛选条件）→ 正常加载；
     *  · 列表已有数据（返回本页）→ 按**当前已加载的条数**重取一次覆盖写回，
     *    条数与 id 顺序都不变，LazyColumn 的滚动位置自然保住，
     *    同时还能拿到详情/编辑里刚改过的姓名与标签。
     * 刷新失败静默忽略：一次后台刷新失败不该让用户丢掉已经翻到的位置。
     */
    fun initOrRefresh() {
        val current = _state.value
        if (current.list.isEmpty()) {
            load()
            return
        }
        // 超过一页上限就不刷新了：分多次取反而会让列表条数抖动，位置更不稳
        if (current.list.size > MAX_REFRESH_PAGE_SIZE) return
        viewModelScope.launch {
            val window = current.query.copy(page = 1, pageSize = current.list.size)
            try {
                val page = repo.list(window)
                _state.update {
                    it.copy(
                        list = page.value.list,
                        total = page.value.total,
                        fromCache = page.fromCache,
                        savedAt = page.savedAt,
                        error = null,
                    )
                }
            } catch (_: Exception) {
                // 静默：保留原有列表
            }
        }
    }

    private companion object {
        /** 与后端 /persons 的 pageSize 上限（200）对齐 */
        const val MAX_REFRESH_PAGE_SIZE = 200
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PersonListScreen(
    onOpenPerson: (Int) -> Unit,
    onCreatePerson: () -> Unit,
) {
    val container = LocalAppContainer.current
    val tokens = AppTheme.tokens
    val vm: PersonListViewModel = com.village.population.ui.containerViewModel {
        PersonListViewModel(it.personRepository, it.metaRepository)
    }
    val state by vm.state.collectAsStateWithLifecycle()
    var villagePickerOpen by remember { mutableStateOf(false) }
    // 状态 / 性别 / 年龄三个筛选各自一个弹窗入口
    var statusPickerOpen by remember { mutableStateOf(false) }
    var genderPickerOpen by remember { mutableStateOf(false) }
    var agePickerOpen by remember { mutableStateOf(false) }
    // 标签是多选，走自己的弹窗（PersonTagPicker.kt），不复用单选 ChoiceDialog
    var tagPickerOpen by remember { mutableStateOf(false) }
    // rememberLazyListState 内部是 rememberSaveable：从详情返回时 NavHost 会按
    // 目的地恢复保存态，滚动位置跟着回来。少了它，每次重组都是从第 0 项开始。
    val listState = rememberLazyListState()

    LaunchedEffect(Unit) {
        vm.loadVillages()
        // 标签字典与村庄并行拉：两者都是「筛选行要用」的字典数据，
        // 串行只会让第二颗 chip 晚一拍才可用
        vm.loadTags()
        // 消费一次性筛选（工作台跳过来时带的）
        val pending = container.personFilterBus.consume()
        // 带筛选过来必须整体重载（筛选条件变了，旧列表不能留），
        // 其余情况（含从详情/编辑返回）走原地刷新，保住已加载条数与滚动位置
        if (pending != null) vm.applyPendingFilter(pending) else vm.initOrRefresh()
    }

    Scaffold(
        topBar = {
            // 标题即设计稿 .topbar：透明底 + 18sp 加粗墨色（见 AppTopBar）
            AppTopBar(
                title = "人口档案",
                actions = {
                    // 总数放在标题栏右侧（设计稿的 `.bar .rt`）：
                    // 放在内容区会跟着列表一起滚走，而「筛选后到底有多少人」是要随时能看见的
                    Text(
                        "共 ${state.total} 人",
                        style = MaterialTheme.typography.bodyMedium.tabular(),
                        color = tokens.ink2,
                        modifier = Modifier.padding(end = 16.dp),
                    )
                },
            )
        },
        floatingActionButton = {
            // 设计稿 .fab：52dp 方圆角（18dp 圆角）纯图标按钮，不是带文字的延长丸——
            // 「新增」两个字占掉按钮一半宽度，而加号本身已经说清了动作；
            // 品牌底 + 白字（Material 默认用的是 primaryContainer，浅蓝底上放浅蓝字，
            // 在户外的强光下几乎看不见）
            FloatingActionButton(
                onClick = onCreatePerson,
                shape = RoundedCornerShape(18.dp),
                containerColor = tokens.brand,
                contentColor = androidx.compose.ui.graphics.Color.White,
                // 阴影与卡片同一档（4dp）。FAB 没有 shadowElevation 命名参数，
                // 走 FloatingActionButtonDefaults.elevation（默认 defaultElevation
                // 6dp 比卡片还重，悬浮件比内容层还「糊」不符合层次关系）
                elevation = FloatingActionButtonDefaults.elevation(
                    defaultElevation = AppShapes.cardElevation,
                ),
                modifier = Modifier.size(52.dp),
            ) {
                Icon(
                    Icons.Filled.Add,
                    contentDescription = "新增人员",
                    modifier = Modifier.size(22.dp),
                )
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Column(
                Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                // 缓存横幅放在最上面（设计稿位置）：它是在说「下面这一屏数据别太当真」，
                // 得先看到它再看数字，压在列表下面就成了马后炮
                if (state.fromCache) {
                    OfflineBanner("离线数据（${DateText.describeAge(state.savedAt)}），联网后会自动刷新")
                }

                // 状态条压在搜索框上面：网格员在列表页最常问的是「我刚录的人传上去没」，
                // 这一行答的就是这个问题，点一下还能当场补传
                SyncStatusBar()

                SearchField(
                    value = state.query.keyword,
                    onValueChange = vm::onKeyword,
                    placeholder = "搜姓名 / 身份证号 / 手机号",
                    onSearch = { vm.search() },
                )

                // 筛选片用 FlowRow 自动换行，不再用「一行 + 横向滚动」：
                // 手机上这一排本来就能凑到 4 个（在册/村庄/重点人群/重置），
                // 横向滚动会把最后一个直接挤出屏幕——用户看不到「重置」，
                // 只会觉得筛选区坏了、还退不出筛选。换行后每个 chip 都在可见范围内。
                FlowRow(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    // 状态：默认「在册」，可切到已死亡 / 已迁出 / 全部。
                    // 选中时跟一枚对勾（设计稿 .chip.on 里的 check）：
                    // 「已选上」这件事不能只靠底色——色弱用户在户外更认形状
                    AppChip(
                        text = state.statusFilter.label,
                        selected = state.statusFilter != StatusFilter.ACTIVE,
                        onClick = { statusPickerOpen = true },
                        selectedIcon = Icons.Filled.Check,
                    )
                    // 性别、年龄段：现场核对时最常用的两个维度
                    //（「是不是这家的老太太」「这个娃满 18 了没」）。
                    // 有值时 chip 直接显示取值，不再显示「性别」，一眼能看出筛了什么
                    AppChip(
                        text = when (state.query.gender) {
                            "MALE" -> "男"
                            "FEMALE" -> "女"
                            else -> "性别"
                        },
                        selected = !state.query.gender.isNullOrBlank(),
                        onClick = { genderPickerOpen = true },
                        selectedIcon = Icons.Filled.Check,
                    )
                    AppChip(
                        text = when {
                            state.query.minAge != null && state.query.minAge == 60 -> "60 岁以上"
                            state.query.maxAge != null && state.query.maxAge == 17 -> "18 岁以下"
                            state.query.minAge != null || state.query.maxAge != null -> "自定义年龄"
                            else -> "年龄"
                        },
                        selected = state.query.minAge != null || state.query.maxAge != null,
                        onClick = { agePickerOpen = true },
                        selectedIcon = Icons.Filled.Check,
                    )
                    // 人员标签：现场最常用的组合筛选（低保 + 独居 + 残疾）。
                    // 文案规则全部在 PersonTagText 里（纯函数、有单测）：
                    // 未选「标签」/ 选 1 个显示标签名 / 选 2 个以上「标签 N 项」
                    AppChip(
                        text = PersonTagText.chipText(state.query.tagIds, state.tagOptions),
                        selected = state.query.tagIds.isNotEmpty(),
                        onClick = { tagPickerOpen = true },
                        selectedIcon = Icons.Filled.Check,
                    )
                    AppChip(
                        text = state.query.village?.take(6) ?: "按村庄",
                        selected = state.query.village != null,
                        onClick = { villagePickerOpen = true },
                    )
                    // 筛完必须让人**看得见筛了什么**：从「低保对象 62 人」点进来却只看到
                    // 「共 62 人」，使用者会怀疑是漏了人，而不是意识到当前是筛选结果。
                    // 用 warn 红色档（设计稿 .chip.warn）：它在说「这是个待清理的筛选」，
                    // 点一下就清，跟普通选中态区分开
                    state.filterLabel?.let { label ->
                        AppChip(
                            text = "重点人群：$label",
                            selected = false,
                            warn = true,
                            onClick = { vm.clearFocusFilter() },
                            trailingIcon = Icons.Filled.Clear,
                        )
                    }
                    // 「重置」只在**用户真的加过筛选**时出现。
                    // 原先的条件里有 activeOnly，而它默认就是 true —— 等于这一颗按钮
                    // 永远挂在那里。一颗常驻却按了没变化的按钮比没有更糟：
                    // 它会让人以为当前列表是被筛过的。
                    if (state.hasUserFilter) {
                        AppChip(text = "重置", selected = false, onClick = { vm.clearFilters() })
                    }
                }
            }

            when {
                // 首屏用骨架屏而不是居中转圈：村里网络慢，转圈只说明「在等」，
                // 骨架说明「马上有一列人，长这样」，等的是同一段时间但页面不像空的
                state.loading -> PersonListSkeleton()
                state.error != null -> ErrorBox(state.error!!) { vm.load() }
                state.list.isEmpty() -> if (state.hasUserFilter) {
                    EmptyBox(
                        message = "没有找到匹配的村民",
                        description = "换个关键词试试，或者清空筛选看全部在册人员",
                        actionLabel = "清空筛选",
                        onAction = { vm.clearFilters() },
                        icon = Icons.Filled.SearchOff,
                    )
                } else {
                    EmptyBox(
                        message = "还没有人员档案",
                        description = "可以从电脑端批量导入，也可以直接在这里新增一个人",
                        actionLabel = "新增人员",
                        onAction = onCreatePerson,
                        icon = Icons.Filled.PersonAdd,
                    )
                }
                else -> LazyColumn(
                    state = listState,
                    contentPadding = PaddingValues(start = 14.dp, end = 14.dp, bottom = 88.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(state.list, key = { it.id }) { person ->
                        PersonRow(person) { onOpenPerson(person.id) }
                    }
                    if (state.hasMore) {
                        item {
                            LaunchedEffect(state.list.size) { vm.loadMore() }
                            // 这里是**自动**加载（滑到底就触发），所以文案不能写
                            // 「上拉加载更多」——用户不需要上拉，看到的是一行提示在等。
                            // 加一枚 14dp 的转圈，是为了让「怎么不动了」这一秒有交代。
                            Row(
                                Modifier.fillMaxWidth().padding(16.dp),
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(14.dp),
                                    strokeWidth = 2.dp,
                                    color = tokens.ink3,
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    "正在加载更多…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = tokens.ink3,
                                )
                            }
                        }
                    } else {
                        item {
                            Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
                                Text(
                                    "已显示全部 ${state.total} 人",
                                    style = MaterialTheme.typography.bodySmall.tabular(),
                                    color = tokens.ink3,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (villagePickerOpen) {
        VillageChooserDialog(
            villages = state.villages,
            current = state.query.village,
            onDismiss = { villagePickerOpen = false },
            onSelect = {
                vm.onVillage(it)
                villagePickerOpen = false
            },
        )
    }

    if (statusPickerOpen) {
        ChoiceDialog(
            title = "人员状态",
            options = listOf(
                ChoiceItem("在册", "正常 + 迁入（默认）"),
                ChoiceItem("已死亡", "只查死亡注销的档案"),
                ChoiceItem("已迁出", "只查迁出本村的档案"),
                ChoiceItem("全部状态", "含死亡与迁出的历史档案"),
            ),
            selectedIndex = StatusFilter.entries.indexOf(state.statusFilter),
            onDismiss = { statusPickerOpen = false },
            onSelect = { index ->
                vm.onStatus(StatusFilter.entries[index])
                statusPickerOpen = false
            },
        )
    }

    if (genderPickerOpen) {
        ChoiceDialog(
            title = "性别",
            options = listOf(ChoiceItem("不限"), ChoiceItem("男"), ChoiceItem("女")),
            selectedIndex = when (state.query.gender) {
                "MALE" -> 1
                "FEMALE" -> 2
                else -> 0
            },
            onDismiss = { genderPickerOpen = false },
            onSelect = { index ->
                vm.onGender(listOf(null, "MALE", "FEMALE")[index])
                genderPickerOpen = false
            },
        )
    }

    if (agePickerOpen) {
        ChoiceDialog(
            title = "年龄",
            options = listOf(
                ChoiceItem("不限"),
                // 与后端 ELDERLY_MIN_AGE 一致；「18 岁以下」传 17，因为 maxAge 是闭区间
                ChoiceItem("60 岁以上", "含 60 岁"),
                ChoiceItem("18 岁以下", "不含 18 岁"),
            ),
            selectedIndex = when {
                state.query.minAge == 60 -> 1
                state.query.maxAge == 17 -> 2
                else -> 0
            },
            onDismiss = { agePickerOpen = false },
            onSelect = { index ->
                when (index) {
                    1 -> vm.onAgeRange(60, null)
                    2 -> vm.onAgeRange(null, 17)
                    else -> vm.onAgeRange(null, null)
                }
                agePickerOpen = false
            },
        )
    }

    if (tagPickerOpen) {
        PersonTagPickerDialog(
            options = state.tagOptions,
            initialIds = state.query.tagIds,
            initialMode = state.query.tagMode,
            onDismiss = { tagPickerOpen = false },
            onConfirm = { ids, mode ->
                vm.applyTagFilter(ids, mode)
                tagPickerOpen = false
            },
        )
    }
}

/** 单选弹窗里的一行 */
private data class ChoiceItem(val label: String, val hint: String? = null)

/**
 * 单选弹窗（状态 / 性别 / 年龄共用）。
 *
 * 三处交互完全一样：列几个互斥选项、当前项打勾、点完立刻筛选。
 * 写成三份迟早会出现「有的能取消、有的不能」这种不一致，
 * 而这三颗 chip 就在同一行上，任何一点不一致都会被并排对比出来。
 */
@Composable
private fun ChoiceDialog(
    title: String,
    options: List<ChoiceItem>,
    selectedIndex: Int,
    onDismiss: () -> Unit,
    onSelect: (Int) -> Unit,
) {
    val tokens = AppTheme.tokens
    androidx.compose.ui.window.Dialog(onDismissRequest = onDismiss) {
        Surface(
            shape = RoundedCornerShape(AppShapes.card),
            color = MaterialTheme.colorScheme.surface,
        ) {
            Column(Modifier.padding(16.dp)) {
                Text(title, style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.height(6.dp))
                options.forEachIndexed { index, option ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clickable { onSelect(index) }
                            .padding(vertical = 14.dp, horizontal = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                option.label,
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = if (index == selectedIndex) FontWeight.Bold else FontWeight.Normal,
                            )
                            option.hint?.let {
                                Text(it, style = MaterialTheme.typography.bodySmall, color = tokens.ink3)
                            }
                        }
                        if (index == selectedIndex) {
                            Icon(
                                Icons.Filled.Check,
                                contentDescription = null,
                                tint = tokens.brand,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    androidx.compose.material3.TextButton(onClick = onDismiss) { Text("取消") }
                }
            }
        }
    }
}

/**
 * 村庄选择弹窗。
 *
 * 单独写而不用 PickerField：村庄有上百个，而且这里还要显示每村人数——
 * 「村名 + 人数」能帮网格员确认自己选的是不是想看的那个村（同名村并不罕见）。
 */
@Composable
private fun VillageChooserDialog(
    villages: List<VillageDto>,
    current: String?,
    onDismiss: () -> Unit,
    onSelect: (String?) -> Unit,
) {
    var keyword by remember { mutableStateOf("") }
    val tokens = AppTheme.tokens
    val filtered = remember(keyword, villages) {
        if (keyword.isBlank()) villages else villages.filter { it.name.contains(keyword, ignoreCase = true) }
    }
    androidx.compose.ui.window.Dialog(onDismissRequest = onDismiss) {
        Surface(
            shape = RoundedCornerShape(AppShapes.card),
            color = MaterialTheme.colorScheme.surface,
        ) {
            Column(Modifier.padding(16.dp)) {
                Text("选择村庄", style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.height(10.dp))
                InlineSearchField(
                    value = keyword,
                    onValueChange = { keyword = it },
                    placeholder = "搜索村名",
                )
                Spacer(Modifier.height(10.dp))
                LazyColumn(Modifier.height((filtered.size.coerceIn(1, 8) * 52 + 8).dp)) {
                    items(filtered, key = { it.name }) { village ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clickable { onSelect(village.name) }
                                .padding(vertical = 14.dp, horizontal = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                village.name,
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = if (village.name == current) FontWeight.Bold else FontWeight.Normal,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                "${village.personCount} 人",
                                style = MaterialTheme.typography.bodyMedium,
                                color = tokens.ink2,
                            )
                        }
                    }
                }
                Spacer(Modifier.height(6.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    androidx.compose.material3.TextButton(onClick = { onSelect(null) }) { Text("不限村庄") }
                    androidx.compose.material3.TextButton(onClick = onDismiss) { Text("取消") }
                }
            }
        }
    }
}

/**
 * 人员行，对应设计稿的 `.p-card`：44dp 头像圆牌 + 姓名（性别年龄随行）+
 * 证件号 · 村庄 + 标签胶囊。
 *
 * 第二行放证件号而不是网格/住址：现场核人靠的是「年纪 + 尾号」，
 * 号码能对上就基本确认是同一个人；住址那一列在村里几乎都是同一个村名，没有区分度。
 *
 * 这里用完整号码、不做脱敏：这一屏就是拿着手机对着人核身份的，
 * 抹掉前 6 位与中间位之后反而没法逐位核对。号码太长时按行尾省略，
 * 点进详情能看到完整的。
 *
 * 卡片化（设计稿 v3 定稿）：20dp 圆角 + 4dp 阴影 + 1px 浅描边兜底 + 16dp 级留白，
 * 与首页指标卡、分区卡同一套 [AppShapes]；头像圆牌把视觉重心收到左侧，
 * 扫读时先落点再落到文字。
 *
 * 标签为什么排在文字下方而不是设计稿画右侧竖列：真实数据一个人挂四五个
 * 标签是常事（低保 + 残疾 + 老年 + 党员…），竖列会把卡片撑到半屏高；
 * 成排换行在标签多时只增高不撑宽，与设计稿的胶囊样式（.p-tag 10sp 彩色胶囊）
 * 保持一致。
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PersonRow(person: PersonDto, onClick: () -> Unit) {
    val tokens = AppTheme.tokens
    Surface(
        color = MaterialTheme.colorScheme.surface,
        shape = RoundedCornerShape(AppShapes.card),
        shadowElevation = AppShapes.cardElevation,
        tonalElevation = 0.dp,
        // 1px 浅描边兜底：个别低端机 Layer 合成会裁掉阴影，描边保证层次不消失
        border = BorderStroke(1.dp, tokens.line),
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
                        // 设计稿 .p-name 15px 700：列表行不是标题，用 20sp 会把
                        // 一屏能扫的人数砍掉一半
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Bold,
                        color = tokens.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Spacer(Modifier.width(6.dp))
                    // 性别年龄是纯文字而不是徽章（设计稿 .p-name span 11px 三级灰）：
                    // 它是名字的补充说明，做成彩色小方块会跟真正的标签胶囊抢注意力
                    Text(
                        "${if (person.gender == "FEMALE") "女" else "男"} · " +
                            "${person.age ?: DateText.ageOf(person.birthDate) ?: "?"} 岁",
                        style = MetaTextStyle,
                        color = tokens.ink3,
                        maxLines = 1,
                    )
                }
                Spacer(Modifier.height(3.dp))
                Text(
                    listOfNotNull(
                        person.idCard?.takeIf { it.isNotBlank() },
                        person.village?.takeIf { it.isNotBlank() },
                    ).joinToString(" · ").ifBlank { "—" },
                    style = MetaTextStyle,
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
                        person.tags.take(4).forEach { tag ->
                            TagPill(tag.name, parseHexColor(tag.color, tokens.brand))
                        }
                        if (person.tags.size > 4) {
                            TagPill("+${person.tags.size - 4}", tokens.ink3)
                        }
                    }
                }
            }
        }
    }
}
