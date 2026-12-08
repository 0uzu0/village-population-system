package com.village.population.data.sync

import com.village.population.data.local.queue.OfflineQueue
import com.village.population.data.local.queue.OpType
import com.village.population.data.local.queue.QueuedOp
import com.village.population.data.local.queue.SyncConflict
import com.village.population.data.remote.ApiException
import com.village.population.data.remote.ApiExecutor
import com.village.population.data.remote.ApiService
import com.village.population.data.remote.dto.PersonCreateRequest
import com.village.population.util.toUserMessage
import kotlinx.serialization.json.Json

/**
 * 行版本（row_version）冲突的落地处理。
 *
 * 为什么单独一个类：冲突的两头都不在同步引擎手里——「服务器现在是什么」要再拉一次详情，
 * 「本机当时填了什么」躺在队列文件的 payload 里。引擎只负责发现 409 并把那条操作挑出来，
 * 读盘、取服务器值、按用户选择重提都收在这里，引擎不必知道 payload 长什么样。
 *
 * 为什么不能「自动以本机为准」：两个网格员可能同时更新同一个人的档案，
 * 谁后写谁赢看似公平，但输的那一方是**悄悄**丢掉的——用户以为改成功了。
 * 宁可打断他一次，让他看见两边差在哪。
 */
class ConflictResolver(
    private val api: ApiService,
    private val exec: ApiExecutor,
    private val queue: OfflineQueue,
    private val json: Json,
) {

    /**
     * 把一条撞上 409 的操作标成「冲突待处理」，并抓下两边的值。
     *
     * 返回 false 表示连冲突快照都没抓成（比如恰好断网），调用方应保留原有的重试语义——
     * 标不上冲突却把 attempts 打到 MAX_ATTEMPTS，等于把这条修改扔了。
     */
    suspend fun markConflict(op: QueuedOp, error: ApiException): Boolean {
        if (!isVersionConflictOf(op, error)) return false
        val id = op.refId ?: return false
        val server = runCatching { exec.data { api.person(id) } }.getOrNull() ?: return false
        val local = decodeLocal(op)
        val conflict = SyncConflict(
            serverRowVersion = server.rowVersion,
            localName = local?.name,
            serverName = server.name,
            localBirthDate = local?.birthDate,
            serverBirthDate = server.birthDate,
            localPhone = local?.phone,
            serverPhone = server.phone,
            // 状态不在更新请求体里（它走单独的变更接口），所以「本机值」只能缺省；
            // 服务器值仍然照常展示，至少能让用户发现「这人已经被标成死亡了」。
            localStatus = localStatusOf(),
            serverStatus = server.status,
            serverUpdatedAt = server.updatedAt,
        )
        queue.update(op.copy(conflict = conflict, lastError = error.message))
        return true
    }

    /**
     * 在线提交时就撞上冲突：先把修改落进队列（否则这次编辑内容当场丢失），
     * 再按离线重放同样的方式标记冲突，界面只看到一个「待处理」。
     */
    suspend fun enqueueConflict(op: QueuedOp, error: ApiException): Boolean {
        queue.enqueue(op)
        return markConflict(op, error)
    }

    /**
     * 采用服务器版本：本机这次修改整体作废，删掉队列里这条就够。
     * 不顺手把服务器值回填到本地缓存，是因为下一次打开详情本来就会重新拉。
     */
    fun adoptServer(op: QueuedOp) {
        queue.remove(op.id)
    }

    /**
     * 以本机覆盖：用服务器最新 rowVersion 重新提交。
     *
     * 为什么不直接改 payload 里的 rowVersion 就重发：那个数字必须**等于服务器此刻的值**
     * 才会被接受，凭猜测填只会再撞一次 409。所以先把详情读回来，用读到的版本重提；
     * 读不到（断网）就保留冲突标记，绝不当成成功。
     */
    suspend fun overwriteWithLocal(op: QueuedOp): Boolean {
        val id = op.refId ?: return false
        val local = decodeLocal(op) ?: return false
        val latest = runCatching { exec.data { api.person(id) } }.getOrNull() ?: return false
        val request = local.copy(rowVersion = latest.rowVersion)
        return runCatching {
            exec.data { api.updatePerson(id, request, op.idempotencyKey ?: op.id) }
        }.fold(
            onSuccess = {
                queue.remove(op.id)
                true
            },
            onFailure = { e ->
                // 又撞 409：这一瞬间有人抢先改了。把快照刷成最新的，继续等用户裁决，
                // 而不是把它当成「已覆盖」——那会让用户以为自己的版本上去了。
                queue.update(
                    op.copy(
                        conflict = op.conflict?.copy(
                            serverRowVersion = latest.rowVersion,
                            serverUpdatedAt = latest.updatedAt,
                        ),
                        lastError = e.toUserMessage(),
                    ),
                )
                false
            },
        )
    }

    /** 只处理「更新人员」的行版本冲突；新增/上传的 409 是别的原因（身份证重复、幂等冲突） */
    private fun isVersionConflictOf(op: QueuedOp, error: ApiException): Boolean =
        op.type == OpType.UPDATE_PERSON && op.refId != null && error.isVersionConflict

    private fun decodeLocal(op: QueuedOp): PersonCreateRequest? =
        runCatching { json.decodeFromString(PersonCreateRequest.serializer(), op.payload) }.getOrNull()

    /** 更新请求体里没有 status 字段；将来若加上，这里会自动带出本机值 */
    private fun localStatusOf(): String? = null
}
