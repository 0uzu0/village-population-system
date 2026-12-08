package com.village.population.data.sync

import com.village.population.data.local.queue.OfflineQueue
import com.village.population.data.local.queue.QueuedOp
import com.village.population.data.remote.ApiException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.IOException

/** 一次同步的结果。UI 与 Worker 都按它决定后续动作 */
sealed interface SyncOutcome {
    /** 队列空，没什么可做的 */
    data object NothingToDo : SyncOutcome

    /** 没登录，不处理 */
    data object NotSignedIn : SyncOutcome

    /**
     * 全部/部分处理完成。[exhausted] > 0 表示有记录重试到头了，需要用户手动处理；
     * [conflict] > 0 表示有记录卡在行版本冲突上，等用户在冲突对话框里二选一。
     */
    data class Done(
        val sent: Int,
        val exhausted: Int,
        val shouldRetry: Boolean,
        val conflict: Int = 0,
    ) : SyncOutcome

    /** 网络仍然不通，本次中止（保留重试次数，等系统再次调度） */
    data class NetworkDown(val sent: Int, val remaining: Int) : SyncOutcome

    /** 登录态失效，停止并通知 UI */
    data class SessionExpired(val sent: Int, val remaining: Int) : SyncOutcome
}

/**
 * 离线队列的执行引擎（纯逻辑，可单元测试）。
 *
 * 处理顺序与失败策略都是有讲究的：
 *  - **先进先出**：同一条走访路线上先采的人先入库，避免出现「家庭成员引用了还没建的人」；
 *  - 网络不通立刻中止整轮（而不是逐条重试到底）：村里信号时有时无，
 *    连续重试只会耗电，不如把剩余次数留给下一次系统调度；
 *  - 业务性失败（身份证重复、校验位错误）标记为「到底了」并不再自动重试——
 *    这类错误重试一万次结果都一样，只会让队列看起来永远同步不完。
 */
class SyncEngine(
    private val queue: OfflineQueue,
    private val replayer: SyncReplayer,
    /**
     * 只依赖一个「取 token」的函数，而不是整个 SessionState。
     * 这样引擎就是纯逻辑，可以在 JVM 上直接测——离线重放这种
     * 「平时不会走、一出问题就难查」的路径，恰恰最需要测试覆盖。
     */
    private val tokenProvider: () -> String?,
    /**
     * 冲突处理器。给默认 null 是为了让单元测试与纯逻辑场景可以不要它；
     * 为 null 时 409 退回旧行为（标记到底、留在队列里），不会崩。
     */
    private val conflictResolver: ConflictResolver? = null,
) {
    /** WorkManager 与手动同步可能同时触发；串行化，防止同一队列被并发重放两次 */
    private val runMutex = Mutex()

    suspend fun run(): SyncOutcome = runMutex.withLock {
        if (tokenProvider().isNullOrBlank()) return SyncOutcome.NotSignedIn

        val ops = queue.all()
        if (ops.isEmpty()) return SyncOutcome.NothingToDo

        var sent = 0
        for (op in ops) {
            if (op.exhausted) continue
            // 已经标了冲突的操作在等用户裁决，重放它只会再撞一次 409
            if (op.conflict != null) continue
            try {
                replayer.replay(op)
                queue.removeWithFile(op)
                sent++
            } catch (e: ApiException) {
                if (e.isUnauthorized) {
                    return SyncOutcome.SessionExpired(sent, queue.count())
                }
                // 行版本冲突必须排在最前面判断：它的 retryable 是 false，
                // 落到下面那个 else 就会被当成「业务错误、重试到底」——
                // 用户看到的就是「改了半天，队列里一条红字，改的内容没了」。
                if (conflictResolver != null && conflictResolver.markConflict(op, e)) {
                    continue
                }
                if (e.retryable) {
                    val next = op.copy(attempts = op.attempts + 1, lastError = e.message)
                    queue.update(next)
                } else {
                    // 业务不可恢复：一次到位标记为「重试到底」，保留在列表里让用户看到原因
                    queue.update(op.copy(attempts = QueuedOp.MAX_ATTEMPTS, lastError = e.message))
                }
            } catch (e: IOException) {
                // 网络不通不是业务失败：attempts 不增加，弱网重连后还能继续重试；
                // 但仍立刻中止本轮，不逐条白耗电，等系统下一次调度。
                queue.update(op.copy(lastError = e.message))
                return SyncOutcome.NetworkDown(sent, queue.count())
            }
        }

        val remaining = queue.all()
        return SyncOutcome.Done(
            sent = sent,
            exhausted = remaining.count { it.exhausted },
            // 冲突项不算「还要再试」：它等的是人，不是网络，让 Worker 一直 retry 只是白耗电
            shouldRetry = remaining.any { !it.exhausted && it.conflict == null },
            conflict = remaining.count { it.conflict != null },
        )
    }
}
