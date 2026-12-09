package com.village.population.ui.screens.person

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.village.population.data.remote.dto.TagDto
import com.village.population.ui.components.AppChip
import com.village.population.ui.components.parseHexColor
import com.village.population.ui.theme.AppShapes
import com.village.population.ui.theme.AppTheme
import com.village.population.util.PersonTagText

/**
 * 人员标签**多选**弹窗。
 *
 * 为什么不能复用列表页的 `ChoiceDialog`：那个是单选（点一行立刻替换筛选并关窗），
 * 而标签筛选天生是多选——「低保 + 独居」这种组合在村里是最常见的一次查询。
 * 硬套单选会变成「点第二下就把第一下顶掉」，用户会以为多选坏了。
 *
 * 交互上跟单选弹窗保持一致的两点：
 *  · 勾选只是**草稿**，按「确定」才生效；点「取消」/点遮罩关掉，筛选一点不变
 *    （现场常见：点开看一眼有哪些标签，然后退出来）；
 *  · 点「清空」也只清草稿、不立刻生效——否则「清空」之后再按「取消」，
 *    筛选却已经被清掉了，那个「取消」就是骗人的。
 *
 * 弹窗内容全部是纯展示：文案走 [PersonTagText]，本文件不写任何中文规则。
 */
@Composable
fun PersonTagPickerDialog(
    options: List<TagDto>,
    initialIds: List<Int>,
    initialMode: String,
    onDismiss: () -> Unit,
    onConfirm: (ids: List<Int>, mode: String) -> Unit,
) {
    val tokens = AppTheme.tokens
    // 以打开那一刻的筛选为初始值；用 initialIds 当 key，筛选在弹窗开着时被别处改动也不会打架
    var selected by remember(initialIds) { mutableStateOf(initialIds.toSet()) }
    var mode by remember(initialMode) {
        mutableStateOf(
            if (initialMode == PersonTagText.MODE_ALL) PersonTagText.MODE_ALL else PersonTagText.MODE_ANY,
        )
    }
    val count = selected.size

    androidx.compose.ui.window.Dialog(onDismissRequest = onDismiss) {
        Surface(
            shape = RoundedCornerShape(AppShapes.card),
            color = MaterialTheme.colorScheme.surface,
        ) {
            Column(Modifier.widthIn(max = 420.dp).padding(16.dp)) {
                Text(PersonTagText.pickerTitle(), style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.height(4.dp))
                // 汇总行常驻：勾了 5 个之后列表可能已经滚到别处，
                // 「到底选了几个」不能只靠用户自己数对勾
                Text(
                    PersonTagText.selectionCountText(count),
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.ink3,
                )
                Spacer(Modifier.height(10.dp))

                if (options.isEmpty()) {
                    // 字典没同步过（新装、从没联网）：这里必须说人话，
                    // 而不是给一个空白列表让人以为「村里没有标签」。
                    // 已有的筛选条件仍然保留，按「确定」不会丢。
                    Text(
                        "本机还没有标签字典。联网后标签会自动同步，届时这里就能勾选了。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = tokens.ink2,
                    )
                } else {
                    // 标签可能有几十个，限高 + 内部滚动；不能让它把弹窗撑出屏幕
                    LazyColumn(Modifier.heightIn(max = 320.dp)) {
                        items(options, key = { it.id }) { tag ->
                            TagCheckRow(
                                tag = tag,
                                checked = tag.id in selected,
                                onToggle = {
                                    selected = if (tag.id in selected) selected - tag.id else selected + tag.id
                                },
                            )
                        }
                    }
                }

                // 「任一 / 全部」只在选了 2 个以上时才出现：
                // 选 0 个没有组合可言，选 1 个时两者结果完全相同，
                // 常驻只会多一个「按了没区别」的开关（列表页「重置」踩过同样的坑）。
                if (count >= 2) {
                    Spacer(Modifier.height(12.dp))
                    Text(
                        "组合方式",
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.ink3,
                    )
                    Spacer(Modifier.height(6.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        AppChip(
                            text = PersonTagText.modeLabel(PersonTagText.MODE_ANY),
                            selected = mode == PersonTagText.MODE_ANY,
                            onClick = { mode = PersonTagText.MODE_ANY },
                            selectedIcon = Icons.Filled.Check,
                        )
                        AppChip(
                            text = PersonTagText.modeLabel(PersonTagText.MODE_ALL),
                            selected = mode == PersonTagText.MODE_ALL,
                            onClick = { mode = PersonTagText.MODE_ALL },
                            selectedIcon = Icons.Filled.Check,
                        )
                    }
                    Spacer(Modifier.height(4.dp))
                    Text(
                        PersonTagText.modeHint(mode),
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.ink3,
                    )
                }

                Spacer(Modifier.height(12.dp))
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = {
                            // 只清草稿，等「确定」才落到筛选上（见类注释）
                            selected = emptySet()
                            mode = PersonTagText.MODE_ANY
                        },
                    ) { Text("清空") }
                    Row {
                        TextButton(onClick = onDismiss) { Text("取消") }
                        TextButton(
                            onClick = {
                                onConfirm(
                                    PersonTagText.orderedSelection(selected, options),
                                    // 不足 2 个时强制回到 ANY：单选下 ALL 与 ANY 结果一样，
                                    // 但留在 query 里会让 cacheKey 多一种写法、多一次无谓的请求
                                    if (count >= 2) mode else PersonTagText.MODE_ANY,
                                )
                            },
                        ) {
                            Text("确定", fontWeight = FontWeight.Bold, color = tokens.brandStrong)
                        }
                    }
                }
            }
        }
    }
}

/**
 * 一个标签一行：左边色点 + 名称，右边复选框，整行可点。
 *
 * 为什么用 Checkbox 而不是单选弹窗那种「选中才出现的对勾」：
 * 多选场景下「还能再选」这件事必须一眼可见，复选框是最直白的暗示。
 * 左侧色点取自标签自身的颜色，与列表里 [com.village.population.ui.components.TagPill]
 * 的配色对上——在弹窗里认的颜色，回到列表还是同一个颜色。
 */
@Composable
private fun TagCheckRow(
    tag: TagDto,
    checked: Boolean,
    onToggle: () -> Unit,
) {
    val tokens = AppTheme.tokens
    Row(
        Modifier
            .fillMaxWidth()
            // 整行可点：复选框只有 20dp，戴手套点不准
            .clickable { onToggle() }
            .padding(vertical = 4.dp, horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier
                .size(8.dp)
                .background(parseHexColor(tag.color, tokens.brand), CircleShape),
        )
        Spacer(Modifier.width(8.dp))
        Text(
            tag.name,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = if (checked) FontWeight.Bold else FontWeight.Normal,
            color = tokens.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        // onCheckedChange = null：点击统一走整行的 onToggle，
        // 否则点复选框会触发两次（自身 + 冒泡到行）
        Checkbox(checked = checked, onCheckedChange = null)
    }
}
