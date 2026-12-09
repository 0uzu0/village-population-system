package com.village.population.ui.screens.family

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Home
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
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
import com.village.population.data.remote.dto.FamilyDetailDto
import com.village.population.data.remote.dto.FamilyMemberDto
import com.village.population.data.repository.FamilyRepository
import com.village.population.ui.components.AppDivider
import com.village.population.ui.components.AppTopBar
import com.village.population.ui.components.ErrorBox
import com.village.population.ui.components.InfoRow
import com.village.population.ui.components.LoadingBox
import com.village.population.ui.components.MetaTextStyle
import com.village.population.ui.components.OfflineBanner
import com.village.population.ui.components.SectionCard
import com.village.population.ui.components.TagPill
import com.village.population.ui.components.clickableNoRipple
import com.village.population.ui.components.tabular
import com.village.population.ui.theme.AppShapes
import com.village.population.ui.theme.AppTheme
import com.village.population.util.DateText
import com.village.population.util.FamilyMemberOrder
import com.village.population.util.FamilyText
import com.village.population.util.PersonText
import com.village.population.util.toUserMessage
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * 家庭户详情：这一户是谁、住哪、还有哪些人。
 *
 * 只读（见 FamilyRepository 的注释）。成员行可点，跳到人员详情——
 * 站在这户门口看名单，下一步几乎总是「点开某个人的档案核对」。
 */
data class FamilyDetailUiState(
    val family: FamilyDetailDto? = null,
    val loading: Boolean = true,
    val error: String? = null,
    val fromCache: Boolean = false,
    val savedAt: Long = 0L,
)

class FamilyDetailViewModel(
    private val repo: FamilyRepository,
    private val familyId: Int,
) : ViewModel() {

    private val _state = MutableStateFlow(FamilyDetailUiState())
    val state: StateFlow<FamilyDetailUiState> = _state.asStateFlow()

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val cached = repo.detail(familyId)
                _state.update {
                    it.copy(
                        family = cached.value,
                        loading = false,
                        fromCache = cached.fromCache,
                        savedAt = cached.savedAt,
                    )
                }
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.toUserMessage()) }
            }
        }
    }
}

@Composable
fun FamilyDetailScreen(
    familyId: Int,
    onOpenPerson: (Int) -> Unit,
    onBack: () -> Unit,
) {
    val vm: FamilyDetailViewModel = com.village.population.ui.containerViewModel {
        FamilyDetailViewModel(it.familyRepository, familyId)
    }
    val state by vm.state.collectAsStateWithLifecycle()
    val tokens = AppTheme.tokens

    LaunchedEffect(familyId) { vm.load() }

    Column(Modifier.fillMaxSize()) {
        AppTopBar(title = "家庭户", onBack = onBack)

        val family = state.family
        when {
            state.loading && family == null -> LoadingBox()
            state.error != null && family == null -> ErrorBox(state.error!!) { vm.load() }
            family == null -> LoadingBox()
            else -> Column(
                Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp)
                    .padding(top = 12.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // 户主置顶由后端 ORDER BY 保证，这里再归一一次：顺序只该有一个来源，
                // 见 FamilyMemberOrder 的注释
                val members = FamilyMemberOrder.sortMembers(family.members)

                if (state.fromCache) {
                    OfflineBanner("离线数据（${DateText.describeAge(state.savedAt)}），联网后会自动刷新")
                }

                // 头卡：户号是这一户的身份，地址是第二识别信息（村里说「谁家」往往带门牌）
                Surface(
                    color = MaterialTheme.colorScheme.surface,
                    shape = RoundedCornerShape(AppShapes.card),
                    shadowElevation = AppShapes.cardElevation,
                    tonalElevation = 0.dp,
                    border = androidx.compose.foundation.BorderStroke(1.dp, tokens.line2),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(
                            Modifier.size(46.dp).background(tokens.brandLight, CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Filled.Home,
                                contentDescription = null,
                                tint = tokens.brandStrong,
                                modifier = Modifier.size(22.dp),
                            )
                        }
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text(
                                FamilyText.headName(family.headName),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.Bold,
                                color = tokens.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Spacer(Modifier.height(3.dp))
                            Text(
                                FamilyText.detailSubLine(family.familyNo, family.address),
                                style = MetaTextStyle,
                                color = tokens.ink3,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        Text(
                            "${family.activeMemberCount}",
                            style = MaterialTheme.typography.headlineSmall.tabular(),
                            fontWeight = FontWeight.Bold,
                            color = tokens.ink,
                        )
                        Text(
                            "人",
                            style = MaterialTheme.typography.bodySmall,
                            color = tokens.ink3,
                            modifier = Modifier.padding(start = 2.dp, bottom = 3.dp),
                        )
                    }
                }

                SectionCard(title = "基本信息") {
                    InfoRow("户主", family.headName)
                    InfoRow("所属网格", family.gridName)
                    InfoRow("地址", family.address)
                    InfoRow("家庭编号", family.familyNo)
                    // dissolved=已停用：整户迁走或全户死亡后，这一户不再出现在列表里，
                    // 但只要还有人挂在户上，详情仍然打得开——这时必须说清它不是「在册户」
                    InfoRow("户状态", FamilyText.statusText(family.dissolved))
                }

                SectionCard(title = FamilyText.memberSectionTitle(members.size)) {
                    if (members.isEmpty()) {
                        Text(
                            FamilyText.NO_MEMBER_HINT,
                            style = MaterialTheme.typography.bodySmall,
                            color = tokens.ink3,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                        )
                    } else {
                        members.forEachIndexed { index, member ->
                            if (index > 0) {
                                Box(Modifier.padding(start = 12.dp)) { AppDivider() }
                            }
                            MemberRow(member) {
                                val personId = member.person.id
                                if (personId > 0) onOpenPerson(personId)
                            }
                        }
                    }
                }

                Text(
                    "调整户主或成员增减请在电脑端操作：这些动作要看清全户再动，" +
                        "手机上误点一下就会把人从户里挪走。",
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.ink3,
                )
            }
        }
    }
}

/** 同户成员一行：关系 + 姓名 + 性别年龄 + （非在册时）状态标 */
@Composable
private fun MemberRow(member: FamilyMemberDto, onClick: () -> Unit) {
    val tokens = AppTheme.tokens
    val person = member.person
    val relationLabel = FamilyText.memberRelationLabel(member.isHouseholder, member.relation)
    val genderAge = FamilyText.memberGenderAgeText(person.gender, person.birthDate)
    val statusLabel = PersonText.statusLabel(person.status)

    Row(
        Modifier
            .fillMaxWidth()
            .clickableNoRipple(true, onClick)
            .padding(horizontal = 12.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // 关系做成胶囊而不是一列文字：一屏十来个成员时，左边缘对齐的色块最好扫
        TagPill(
            relationLabel,
            if (member.isHouseholder) tokens.brand else tokens.ink3,
        )
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(
                FamilyText.memberNameText(person.name),
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
                color = tokens.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (genderAge.isNotBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(genderAge, style = MetaTextStyle, color = tokens.ink2)
            }
        }
        if (statusLabel != null) {
            TagPill(statusLabel, tokens.amber)
            Spacer(Modifier.width(6.dp))
        }
        Icon(
            Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = tokens.ink3,
            modifier = Modifier.size(16.dp),
        )
    }
}
