package com.village.population.data.local.queue

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

/**
 * 一次行版本（row_version）冲突的快照。
 *
 * 为什么把两边的值都存进队列文件，而不是只记一个「冲突了」的标记：
 * 冲突多半发生在离线好几天、重放时才撞上的那一刻，那时编辑表单早就关了、
 * 内存里的输入也没了。只有队列里这份快照能把「本机当时填的」和「服务器现在有的」
 * 重新摆到用户面前，让他二选一。
 *
 * 只挑四个关键字段而不是整份档案：对话框要在一屏内读完，
 * 三十个字段逐条对比等于让用户自己去里面找差异。
 */
@Serializable
data class SyncConflict(
    /** 冲突发生时服务器上的行版本号。选「以本机覆盖」必须带它重提，否则再撞一次 409 */
    val serverRowVersion: Int = 0,
    val localName: String? = null,
    val serverName: String? = null,
    val localBirthDate: String? = null,
    val serverBirthDate: String? = null,
    val localPhone: String? = null,
    val serverPhone: String? = null,
    /**
     * 状态不在人员更新请求体里（它走单独的变更接口），所以「本机值」取的是
     * 本机最后一次看到的档案状态，「服务器值」是此刻服务器上的状态。
     * 两边不一样同样要告诉用户：他改完姓名回来，很可能没意识到这人已经被标成死亡。
     */
    val localStatus: String? = null,
    val serverStatus: String? = null,
    val serverUpdatedAt: String? = null,
    val detectedAt: Long = System.currentTimeMillis(),
) {
    /** 关键字段里到底有没有一处不一样。全一样说明只是重复提交，对话框要换一种说法 */
    val differs: Boolean
        get() = listOf(
            localName to serverName,
            localBirthDate to serverBirthDate,
            localPhone to serverPhone,
            localStatus to serverStatus,
        ).any { (mine, theirs) -> mine.orEmpty() != theirs.orEmpty() }
}

/** 队列里一条待同步的写操作 */
@Serializable
data class QueuedOp(
    val id: String = UUID.randomUUID().toString(),
    /** 见 [OpType] */
    val type: String,
    /** 与 type 对应的请求体 JSON。重放时原样发送，不在客户端做二次加工 */
    val payload: String = "{}",
    /** 展示给用户的一句话，如「新增人员 张三」「上传现场照片」 */
    val label: String = "",
    val createdAt: Long = System.currentTimeMillis(),
    val attempts: Int = 0,
    val lastError: String? = null,
    /** 待上传的本地文件绝对路径（拍照留痕）。上传成功后删除 */
    val localFile: String? = null,
    /** 关联的业务 id（如人员 id），用于上传成功后回填 */
    val refId: Int? = null,
    /**
     * 附件归属类型，取值同后端的 BIZ_TYPES（目前是 "PERSON"）。
     * 必须和 [refId] 一起入队：只存本地路径的话，联网后补传的照片会变成
     * 没有归属的孤儿附件——用户在人员详情里永远看不到它。
     */
    val bizType: String? = null,
    /**
     * 拍照时间（epoch 毫秒）。
     * 附件命名以它为准，不能用「补传时刻」：离线时上传时间会全挤在同一分钟，
     * 那样等于把「哪天去谁家拍的」这条线索抹掉。
     */
    val capturedAt: Long? = null,
    /**
     * 幂等键。重放写请求时作为 X-Idempotency-Key 发出，避免网络抖动重发造成重复建档；
     * 缺省时回退到 [id]，兼容旧版本队列文件。
     */
    val idempotencyKey: String? = null,
    /**
     * 行版本冲突快照。非空表示这条操作**卡在人工裁决上**：
     * 引擎不再自动重放它，等用户在冲突对话框里选「采用服务器版本」或「以本机覆盖」。
     * 存在队列文件里而不是只放内存，是因为冲突可能摆好几天没人点——
     * 重启后必须还能看见，否则「改了却不知道有没有生效」比直接报错更糟。
     */
    val conflict: SyncConflict? = null,
) {
    val exhausted: Boolean get() = attempts >= MAX_ATTEMPTS

    companion object {
        /** 重试到这个次数就不再自动重试，留在列表里等用户手动处理或删除 */
        const val MAX_ATTEMPTS = 5
    }
}

/** 支持的离线操作类型。新增一种操作 = 加一个常量 + 在 SyncReplayer 里加一个分支 */
object OpType {
    const val CREATE_PERSON = "CREATE_PERSON"
    const val UPDATE_PERSON = "UPDATE_PERSON"
    const val ADD_PERSON_TAG = "ADD_PERSON_TAG"
    const val PENDING_IGNORE = "PENDING_IGNORE"
    const val PENDING_CONFIRM = "PENDING_CONFIRM"
    const val UPLOAD_FILE = "UPLOAD_FILE"
}

/**
 * 离线写队列（一条操作一个 JSON 文件）。
 *
 * 为什么用文件而不是数据库：队列通常只有个位数到几十条，文件读写足够，
 * 而且「一条操作一个文件」天然让「删除某条」变成一次 unlink，不需要事务。
 * 每条独立文件也意味着某一条写坏了不会拖垮整个队列。
 */
class OfflineQueue(private val dir: File, private val json: Json) {

    /** 一次读盘期间发现的坏文件。通过 [drainCorruptFiles] 上报，避免静默丢队列 */
    private data class CorruptFile(val path: String, val reason: String)

    private val corruptFiles = CopyOnWriteArrayList<CorruptFile>()

    private val _size = MutableStateFlow(0)

    /**
     * 队列长度，供界面显示「N 条待同步」徽标。
     * 做成 StateFlow 而不是每次 count()：底栏徽标要能随入队/同步实时变化，
     * 否则用户会看到「明明存了却没提示」。
     */
    val size: StateFlow<Int> = _size.asStateFlow()

    private val _conflicts = MutableStateFlow<List<QueuedOp>>(emptyList())

    /**
     * 卡在行版本冲突上、等用户裁决的操作。
     * 与 [size] 同源刷新：冲突一落库就要立刻出现在对话框里，
     * 否则用户点完「采用服务器版本」还会被再弹一次。
     */
    val conflicts: StateFlow<List<QueuedOp>> = _conflicts.asStateFlow()

    private fun ensureDir() {
        if (!dir.exists()) dir.mkdirs()
    }

    private fun fileOf(id: String) = File(dir, "$id.json")

    /** 启动时调一次，把磁盘上的实际条数与冲突列表装载进 StateFlow */
    fun refreshSize() {
        refresh()
    }

    /**
     * 长度与冲突列表必须一起刷：两个 StateFlow 各自读盘会出现
     * 「徽标说 3 条、对话框说 1 条冲突、磁盘上其实已经 4 条」的错位。
     */
    private fun refresh() {
        val ops = all()
        _size.value = ops.size
        _conflicts.value = ops.filter { it.conflict != null }
    }

    /** 按入队时间升序（先进先出）。同一条路上先采的人先入库，避免出现引用不存在的家庭 */
    fun all(): List<QueuedOp> {
        ensureDir()
        return dir.listFiles { f -> f.isFile && f.name.endsWith(".json") }
            ?.mapNotNull { file ->
                runCatching { json.decodeFromString(QueuedOp.serializer(), file.readText()) }
                    .getOrElse { e ->
                        // 只跳过坏文件，不让一条写坏的记录拖垮整个队列；同时留痕，
                        // 让「队列莫名其妙少了一条」不再是无声无息的。
                        corruptFiles.add(CorruptFile(file.absolutePath, e.toString()))
                        null
                    }
            }
            ?.sortedBy { it.createdAt }
            ?: emptyList()
    }

    /**
     * 取出并清空自上次调用以来发现的坏队列文件（path → 解析失败原因）。
     * 调用方（如同步引擎 / 诊断上报）可据此记录或上报，保证坏文件不会静默丢失。
     */
    fun drainCorruptFiles(): List<Pair<String, String>> =
        corruptFiles.toList().also { corruptFiles.clear() }.map { it.path to it.reason }

    /**
     * 原子写入：先写 .tmp 再 rename，避免进程被杀时留下半截 JSON（见 JsonCache.kt:34-52）。
     * rename 失败的退路与 JsonCache 一致：直接写目标文件并删掉 tmp。
     */
    private fun writeAtomically(target: File, text: String) {
        val tmp = File(dir, "${target.name}.tmp")
        tmp.writeText(text)
        if (!tmp.renameTo(target)) {
            target.writeText(text)
            tmp.delete()
        }
    }

    fun enqueue(op: QueuedOp) {
        ensureDir()
        writeAtomically(fileOf(op.id), json.encodeToString(QueuedOp.serializer(), op))
        refresh()
    }

    fun update(op: QueuedOp) {
        ensureDir()
        writeAtomically(fileOf(op.id), json.encodeToString(QueuedOp.serializer(), op))
        // 也必须刷：冲突标记、attempts、lastError 都是通过 update 写回的，
        // 只写盘不刷 StateFlow 的话界面永远看不到这些变化。
        refresh()
    }

    fun remove(id: String) {
        fileOf(id).delete()
        refresh()
    }

    /** 本地暂存文件也一并删除，避免拍了几十张照片最后占满存储 */
    fun removeWithFile(op: QueuedOp) {
        op.localFile?.let { runCatching { File(it).delete() } }
        remove(op.id)
    }

    fun count(): Int = all().size

    fun clear() {
        dir.listFiles()?.forEach { it.delete() }
        _size.value = 0
        _conflicts.value = emptyList()
    }
}
