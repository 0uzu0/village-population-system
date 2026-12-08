package com.village.population.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CloudDone
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.village.population.data.sync.SyncOutcome
import com.village.population.ui.LocalAppContainer
import com.village.population.ui.theme.AppTheme
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 首页/列表页顶部的同步状态条。
 *
 * 村里用手机的人不会去「我的」里找队列——他们只关心「我刚才登记的那户，传上去了吗」。
 * 所以这件事必须摆在第一屏，并且一眼能看出「还有几条没传」。
 *
 * 直接读 [LocalAppContainer] 而不是走 ViewModel：它要在多个页面复用，
 * 而各页面的 ViewModel 各有各的加载时机，挂上去反而会互相拖累。
 */
@Composable
fun SyncStatusBar(modifier: Modifier = Modifier) {
    val container = LocalAppContainer.current
    val pending by container.queue.size.collectAsStateWithLifecycle()
    val lastSyncAt by container.settings.lastSyncAtFlow.collectAsStateWithLifecycle(initialValue = 0L)
    val scope = rememberCoroutineScope()
    var syncing by remember { mutableStateOf(false) }
    val tokens = AppTheme.tokens

    val settled = pending == 0 && !syncing
    val lastText = if (lastSyncAt > 0L) clockOf(lastSyncAt) else "尚未同步"

    Surface(
        modifier = modifier
            .fillMaxWidth()
            .clickableNoRipple(enabled = !syncing) {
                // 手动同步直接跑引擎而不是丢给 WorkManager：WorkManager 的调度有延迟，
                // 用户点了半天没反应会以为坏了，又去点第二次
                scope.launch {
                    syncing = true
                    try {
                        val outcome = container.syncEngine.run()
                        if (outcome is SyncOutcome.Done && outcome.sent > 0) {
                            container.settings.markSynced()
                        }
                    } finally {
                        syncing = false
                    }
                }
            }
            .alpha(if (settled) 0.72f else 1f),
        color = when {
            syncing -> tokens.brandLight
            pending > 0 -> tokens.amberBg
            else -> tokens.quiet
        },
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(
            1.dp,
            when {
                syncing -> tokens.brand
                pending > 0 -> tokens.amberLine
                else -> tokens.line2
            },
        ),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 9.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = if (settled) Icons.Filled.CloudDone else Icons.Filled.Sync,
                    contentDescription = null,
                    tint = when {
                        syncing -> tokens.brand
                        pending > 0 -> tokens.amber
                        else -> tokens.ink3
                    },
                    modifier = Modifier.size(15.dp),
                )
                Spacer(Modifier.size(7.dp))
                Text(
                    text = when {
                        syncing -> "正在同步…"
                        pending > 0 -> "待同步 $pending 条 · 最后同步 $lastText"
                        else -> "已全部同步 · 最后同步 $lastText"
                    },
                    style = MetaTextStyle,
                    color = when {
                        syncing -> tokens.brand
                        pending > 0 -> tokens.amber
                        else -> tokens.ink3
                    },
                )
                Spacer(Modifier.weight(1f))
                Text(
                    text = if (syncing) "" else "立即同步",
                    style = PillTextStyle,
                    color = if (pending > 0) tokens.brand else tokens.ink3,
                )
            }
            if (syncing) {
                Spacer(Modifier.height(7.dp))
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth(),
                    color = tokens.brand,
                    trackColor = tokens.line2,
                )
            }
        }
    }
}

/** 只要时分：日期那一半在「最后同步」这个语境里没人看，反而把一行字撑到换行 */
private fun clockOf(millis: Long): String =
    SimpleDateFormat("HH:mm", Locale.CHINA).format(Date(millis))
