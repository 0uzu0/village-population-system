package com.village.population.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.village.population.data.local.queue.QueuedOp
import com.village.population.data.local.queue.SyncConflict
import com.village.population.ui.LocalAppContainer
import com.village.population.ui.theme.AppTheme
import kotlinx.coroutines.launch

/**
 * 冲突对话框的挂载点，放在 AppRoot 里。
 *
 * 为什么做成全局的、而不是塞在人员编辑页：冲突是同步队列里的状态，
 * 用户可能已经退出编辑页、甚至重开应用才发现「那条改动没生效」。
 * 只有全局弹窗才能在他下次打开应用时把这件事摆到面前。
 */
@Composable
fun SyncConflictHost(onMessage: (String) -> Unit) {
    val container = LocalAppContainer.current
    val conflicts by container.queue.conflicts.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    // 「稍后处理」只把这一条按下不表，队列里的冲突状态不动——下次进来还会提醒
    var muted by remember { mutableStateOf<String?>(null) }

    val op = conflicts.firstOrNull { it.id != muted } ?: return
    val conflict = op.conflict ?: return

    SyncConflictDialog(
        conflict = conflict,
        busy = busy,
        onAdoptServer = {
            if (!busy) {
                container.conflictResolver.adoptServer(op)
                onMessage("已采用服务器版本，本机这条修改已放弃")
            }
        },
        onOverwriteLocal = {
            if (!busy) {
                scope.launch {
                    busy = true
                    val ok = container.conflictResolver.overwriteWithLocal(op)
                    busy = false
                    onMessage(
                        if (ok) "已用本机版本覆盖服务器" else "覆盖没成功，仍处于冲突中，请检查网络后重试",
                    )
                }
            }
        },
        onLater = { muted = op.id },
    )
}

/**
 * 行版本冲突的二选一。
 *
 * 界面上必须把两边的值摆在一起：只说「服务器上的更新」，用户没法判断
 * 到底该保哪一份，最后就是凭感觉点一个，等于没做冲突处理。
 */
@Composable
fun SyncConflictDialog(
    conflict: SyncConflict,
    busy: Boolean,
    onAdoptServer: () -> Unit,
    onOverwriteLocal: () -> Unit,
    onLater: () -> Unit,
) {
    val tokens = AppTheme.tokens
    Dialog(onDismissRequest = { if (!busy) onLater() }) {
        Surface(
            shape = RoundedCornerShape(20.dp),
            color = MaterialTheme.colorScheme.surface,
        ) {
            Column(Modifier.padding(18.dp)) {
                Text(
                    text = "这条修改没能同步",
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = tokens.ink,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    text = "服务器上的这份档案在你修改期间被改过了。选一个版本保留，另一个会被覆盖。",
                    style = MetaTextStyle,
                    color = tokens.ink2,
                )
                if (!conflict.serverUpdatedAt.isNullOrBlank()) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "服务器最后修改于 ${conflict.serverUpdatedAt}",
                        style = PillTextStyle,
                        color = tokens.ink3,
                    )
                }
                Spacer(Modifier.height(12.dp))

                Row(Modifier.fillMaxWidth()) {
                    Text("字段", style = PillTextStyle, color = tokens.ink3, modifier = Modifier.width(56.dp))
                    Text("本机值", style = PillTextStyle, color = tokens.ink3, modifier = Modifier.weight(1f))
                    Text("服务器值", style = PillTextStyle, color = tokens.ink3, modifier = Modifier.weight(1f))
                }
                Spacer(Modifier.height(6.dp))
                ConflictRow("姓名", conflict.localName, conflict.serverName)
                ConflictRow("出生日期", conflict.localBirthDate, conflict.serverBirthDate)
                ConflictRow("手机号", conflict.localPhone, conflict.serverPhone)
                ConflictRow(
                    "状态",
                    statusLabel(conflict.localStatus),
                    statusLabel(conflict.serverStatus),
                )

                Spacer(Modifier.height(16.dp))
                PrimaryButton(
                    text = "采用服务器版本（放弃本机修改）",
                    onClick = onAdoptServer,
                    enabled = !busy,
                )
                Spacer(Modifier.height(8.dp))
                ActionButton(
                    text = if (busy) "正在覆盖…" else "以本机版本覆盖（用服务器最新版本重提）",
                    onClick = onOverwriteLocal,
                    enabled = !busy,
                )
                Spacer(Modifier.height(4.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                    TextButton(onClick = onLater, enabled = !busy) {
                        Text("稍后处理", style = MetaTextStyle, color = tokens.ink3)
                    }
                }
            }
        }
    }
}

@Composable
private fun ConflictRow(label: String, local: String?, server: String?) {
    val tokens = AppTheme.tokens
    val changed = local.orEmpty() != server.orEmpty()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 3.dp)
            .background(if (changed) tokens.amberBg else tokens.quiet, RoundedCornerShape(8.dp))
            .padding(horizontal = 6.dp, vertical = 6.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Text(label, style = MetaTextStyle, color = tokens.ink3, modifier = Modifier.width(56.dp))
        Text(
            text = local?.takeIf { it.isNotBlank() } ?: "—",
            style = MetaTextStyle,
            color = tokens.ink,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = server?.takeIf { it.isNotBlank() } ?: "—",
            style = MetaTextStyle,
            color = if (changed) tokens.brand else tokens.ink,
            modifier = Modifier.weight(1f),
        )
    }
}

/** 库里存的是 NORMAL/DEAD 这类代码，直接摆给村干部看没人认得 */
private fun statusLabel(code: String?): String? = when (code?.trim()?.uppercase()) {
    null, "" -> null
    "NORMAL" -> "在册"
    "DEAD" -> "已死亡"
    "MOVED_OUT" -> "已迁出"
    else -> code
}
