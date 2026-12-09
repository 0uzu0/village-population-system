package com.village.population.ui.screens.family

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.SearchOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.village.population.data.remote.dto.FamilyListItemDto
import com.village.population.data.repository.FamilyQuery
import com.village.population.data.repository.FamilyRepository
import com.village.population.ui.components.AppTopBar
import com.village.population.ui.components.EmptyBox
import com.village.population.ui.components.ErrorBox
import com.village.population.ui.components.MetaTextStyle
import com.village.population.ui.components.SearchField
import com.village.population.ui.components.SyncStatusBar
import com.village.population.ui.components.TagPill
import com.village.population.ui.components.clickableNoRipple
import com.village.population.ui.components.tabular
import com.village.population.ui.theme.AppShapes
import com.village.population.ui.theme.AppTheme
import com.village.population.util.FamilyText
import com.village.population.util.toUserMessage
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * 家庭户列表。
 *
 * 为什么单开一屏、而不是塞进人口列表加个开关：现场要办的是两类不同的事——
 * 「找这个人」和「看这一户」。人有一千多、户只有几百；筛选的抓手也不同
 * （人按姓名/证件号，户按户号/户主名）。混在一个列表里，搜索框就必须带一句
 * 「这是搜人还是搜户」的说明，而说明本身就是设计没想清楚的表现。
 *
 * 这一屏**只读**：加减成员、改户主要看清全户再动，手机上误点一下就把人挪走了，
 * 风险远大于收益（与 FamilyRepository 的注释同一口径）。所以没有 FAB，也没有编辑入口。
 */
data class FamilyListUiState(
    val query: FamilyQuery = FamilyQuery(),
    val list: List<FamilyListItemDto> = emptyList(),
    val total: Int = 0,
    val loading: Boolean = false,
    val loadingMore: Boolean = false,
    val error: String? = null,
) {
    val hasMore: Boolean get() = list.size < total
}

class FamilyListViewModel(private val repo: FamilyRepository) : ViewModel() {

    private val _state = MutableStateFlow(FamilyListUiState())
    val state: StateFlow<FamilyListUiState> = _state.asStateFlow()

    fun onKeyword(value: String) = _state.update {
        it.copy(query = it.query.copy(keyword = value, page = 1))
    }

    fun search() = load()

    fun load(append: Boolean = false) {
        viewModelScope.launch {
            val current = _state.value
            _state.update { it.copy(loading = !append, loadingMore = append, error = null) }
            try {
                val page = repo.list(current.query)
                _state.update {
                    it.copy(
                        list = if (append) it.list + page.value.list else page.value.list,
                        total = page.value.total,
                        loading = false,
                        loadingMore = false,
                    )
                }
            } catch (e: Exception) {
                _state.update {
                    it.copy(
                        loading = false,
                        loadingMore = false,
                        // 追加失败只提示、不清掉已有列表：翻到第 5 页失败一次，
                        // 把前 4 页一起抹掉是最糟的处理方式
                        error = if (append) null else e.toUserMessage(),
                    )
                }
            }
        }
    }

    fun loadMore() {
        val current = _state.value
        if (current.loading || current.loadingMore || !current.hasMore) return
        _state.update { it.copy(query = it.query.copy(page = it.query.page + 1)) }
        load(append = true)
    }

    /**
     * 首次进入 / 从家庭详情返回。
     *
     * 返回时不走 `load()`：那是「清空只取第 1 页」，用户翻到的位置会被截回顶部。
     * 这里按**当前已加载条数**重取一次覆盖写回，条数不变、滚动位置自然保住。
     */
    fun initOrRefresh() {
        val current = _state.value
        if (current.list.isEmpty() || current.list.size > MAX_REFRESH_PAGE_SIZE) {
            load()
            return
        }
        viewModelScope.launch {
            runCatching { repo.list(current.query.copy(page = 1, pageSize = current.list.size)) }
                .onSuccess { page ->
                    _state.update { it.copy(list = page.value.list, total = page.value.total, error = null) }
                }
            // 失败静默：一次后台刷新失败不该让用户丢掉已经翻到的位置
        }
    }

    private companion object {
        /** 与后端 GET /families 的 pageSize 上限（500）对齐 */
        const val MAX_REFRESH_PAGE_SIZE = 500
    }
}

@Composable
fun FamilyListScreen(
    onOpenFamily: (Int) -> Unit,
    onBack: () -> Unit,
) {
    val tokens = AppTheme.tokens
    val vm: FamilyListViewModel = com.village.population.ui.containerViewModel {
        FamilyListViewModel(it.familyRepository)
    }
    val state by vm.state.collectAsStateWithLifecycle()
    val listState = rememberLazyListState()

    LaunchedEffect(Unit) { vm.initOrRefresh() }

    Scaffold(
        topBar = {
            AppTopBar(
                title = "家庭户",
                onBack = onBack,
                actions = {
                    // 户数放在标题栏：筛选/搜索后「到底有多少户」要随时看得见
                    Text(
                        FamilyText.totalText(state.total),
                        style = MaterialTheme.typography.bodyMedium.tabular(),
                        color = tokens.ink2,
                        modifier = Modifier.padding(end = 16.dp),
                    )
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Column(
                Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                SyncStatusBar()
                SearchField(
                    value = state.query.keyword,
                    onValueChange = vm::onKeyword,
                    placeholder = "搜家庭编号 / 户主姓名",
                    onSearch = { vm.search() },
                )
            }

            when {
                state.loading && state.list.isEmpty() -> FamilyListSkeleton()
                state.error != null -> ErrorBox(state.error!!) { vm.load() }
                state.list.isEmpty() -> if (state.query.keyword.isNotBlank()) {
                    EmptyBox(
                        message = "没有找到匹配的家庭户",
                        description = "换个户号或户主姓名试试",
                        icon = Icons.Filled.SearchOff,
                    )
                } else {
                    EmptyBox(
                        message = "还没有登记家庭户",
                        description = "家庭的建立与调整在电脑端完成，手机端只读",
                        icon = Icons.Filled.Home,
                    )
                }

                else -> LazyColumn(
                    state = listState,
                    contentPadding = PaddingValues(start = 14.dp, end = 14.dp, bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    items(state.list, key = { it.id }) { item ->
                        FamilyRow(item) { onOpenFamily(item.id) }
                    }
                    if (state.hasMore) {
                        item {
                            LaunchedEffect(state.list.size) { vm.loadMore() }
                            Row(
                                Modifier.fillMaxWidth().padding(vertical = 14.dp),
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                                Spacer(Modifier.width(8.dp))
                                Text("正在加载更多…", style = MetaTextStyle, color = tokens.ink3)
                            }
                        }
                    } else {
                        item {
                            Text(
                                FamilyText.allShownText(state.total),
                                style = MetaTextStyle,
                                color = tokens.ink3,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 14.dp),
                                textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                            )
                        }
                    }
                }
            }
        }
    }
}

/** 一行家庭户：户主姓名 + 人数 + 户号/网格 + 地址，行样式与人员列表同一套 */
@Composable
private fun FamilyRow(item: FamilyListItemDto, onClick: () -> Unit) {
    val tokens = AppTheme.tokens
    // 「数据 → 文字」的规则全部在 FamilyText 里（有单元测试盯着），这里只决定摆哪几行：
    // 拿不到值的行整行不渲染，而不是渲染一行占位符把卡片撑高
    val headName = FamilyText.headName(item.headName)
    val subLine = FamilyText.listSubLine(item.familyNo, item.gridName)
    val address = FamilyText.addressLine(item.address)
    val headStatusPill = FamilyText.headStatusPill(item.headStatus)

    Surface(
        color = MaterialTheme.colorScheme.surface,
        shape = RoundedCornerShape(AppShapes.card),
        shadowElevation = AppShapes.cardElevation,
        tonalElevation = 0.dp,
        border = BorderStroke(1.dp, tokens.line),
        modifier = Modifier.fillMaxWidth().clickableNoRipple(true, onClick),
    ) {
        Row(
            Modifier.padding(horizontal = 14.dp, vertical = 13.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier.size(44.dp).background(tokens.brandLight, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                // 用「户」而不是户主姓氏：这一屏列表里同姓极多，姓反而更难分辨；
                // 真正用来认户的是下面的门牌号
                Text(
                    "户",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.Bold,
                    color = tokens.brandStrong,
                )
            }
            Spacer(Modifier.width(11.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        headName,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Bold,
                        color = tokens.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        FamilyText.memberCountText(item.memberCount),
                        style = MetaTextStyle.tabular(),
                        color = tokens.ink3,
                    )
                }
                if (subLine != null) {
                    Spacer(Modifier.height(3.dp))
                    Text(
                        subLine,
                        style = MetaTextStyle,
                        color = tokens.ink2,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (address != null) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        address,
                        style = MetaTextStyle,
                        color = tokens.ink3,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                // 整户仍算在册、但户主已迁出/死亡：这是要人去处理的事，标出来
                if (headStatusPill != null) {
                    Spacer(Modifier.height(6.dp))
                    TagPill(headStatusPill, tokens.amber)
                }
            }
        }
    }
}

/** 首屏骨架：村里网络慢，骨架说明「马上有一列户」，比居中转圈更不像坏了 */
@Composable
private fun FamilyListSkeleton() {
    val tokens = AppTheme.tokens
    Column(
        Modifier.padding(horizontal = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        repeat(6) {
            Surface(
                color = tokens.quiet,
                shape = RoundedCornerShape(AppShapes.card),
                modifier = Modifier.fillMaxWidth().height(72.dp),
            ) {}
        }
    }
}
