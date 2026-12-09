package com.village.population.util

import com.village.population.data.remote.dto.TagDto

/**
 * 「人员标签」筛选的文案映射层。
 *
 * 为什么单独抽成一层：标签筛选的文案有三种形态（未选 / 选 1 个 / 选 2 个以上），
 * 弹窗里还有「任一 / 全部」两套措辞，这些规则散落在 Composable 的 `when` 里就没法单测了。
 * 而它们恰恰是最容易写错、又最难在真机上复现的部分——要凑出「标签名 7 个字」
 * 或者「恰好选 3 个」全靠手动点。抽成纯函数后，JVM 单测直接跑，不需要设备。
 *
 * 这里全部是纯函数：不碰 Android、不碰 Composable、不读全局状态。
 */
object PersonTagText {

    /**
     * 标签 chip 上最多保留几个字，超出直接截断。
     *
     * 与「按村庄」那颗 chip 的 `village?.take(6)` 同一个数字、同一个做法（不补省略号）：
     * 两颗 chip 在同一行上，一个截断成「XX村…」另一个截断成「XX村」会被看成两种样式。
     * 6 个字在 360dp 宽的机型上已经接近一枚 chip 的舒适上限。
     */
    const val CHIP_MAX_CHARS = 6

    /** 后端 personQuery.ts 只认 `ALL`，其余一律当并集，所以这里也只区分这两档 */
    const val MODE_ANY = "ANY"
    const val MODE_ALL = "ALL"

    /** 一个标签都没选时的 chip 文案 */
    private const val CHIP_LABEL_IDLE = "标签"

    /** 弹窗标题 */
    fun pickerTitle(): String = "按人员标签筛选"

    /**
     * 筛选行里那枚标签 chip 的文案。
     *
     * 三种情形（[selected] 已去重）：
     *  · 未选 → `"标签"`，与「性别」「年龄」保持一致的「维度名」形态；
     *  · 选 1 个 → 直接显示**那个标签的名字**；
     *  · 选 2 个及以上 → `"标签 N 项"`。
     *
     * 为什么选 1 个要显示名字而不是「标签 1 项」：干部在村里最常筛的就是单一标签
     * （低保 / 独居 / 残疾），这类筛选一眼就要能认出来。显示「标签 1 项」等于没说——
     * 用户还得回想自己刚才点的是哪一个，而这正是筛选行存在的意义。
     *
     * 为什么 2 个以上必须显数字：两个标签名连起来（「低保对象 独居老人」）会把
     * 这一行挤爆——FlowRow 上后面那几颗 chip 被顶到第二行，看起来就像筛选区坏了。
     *
     * 兜底：id 在字典里找不到（本机没同步过标签字典、或这个标签已被后端删除，
     * 而筛选条件是从工作台带过来的）时退成 `"标签 1 项"`。既不能显示 `"标签"`
     * ——那会让一枚已经亮着对勾的 chip 看起来像没选；也不能编一个名字出来。
     */
    fun chipText(selected: List<Int>, options: List<TagDto>): String {
        val ids = selected.distinct()
        if (ids.isEmpty()) return CHIP_LABEL_IDLE
        if (ids.size == 1) {
            val name = options.firstOrNull { it.id == ids.first() }?.name?.trim().orEmpty()
            if (name.isEmpty()) return countText(1)
            return name.take(CHIP_MAX_CHARS)
        }
        return countText(ids.size)
    }

    /** `"标签 N 项"`。N 由调用方保证 ≥1 */
    fun countText(count: Int): String = "标签 $count 项"

    /**
     * `tagMode` 的中文名。
     *
     * 未知值回退「任一标签」不是随手写的默认值：后端 `personQuery.ts` 里是
     * `q.tagMode === 'ALL' ? 'ALL' : 'ANY'`，离线索引 `PersonIndex.kt` 同样是
     * `if (q.tagMode == "ALL") ... else ...`——**两处都把非 ALL 当并集**。
     * 文案跟着实际查询口径走，才不会出现「弹窗说全部、列表却按任一筛」。
     */
    fun modeLabel(mode: String): String = when (mode) {
        MODE_ALL -> "全部标签"
        MODE_ANY -> "任一标签"
        else -> "任一标签"
    }

    /**
     * 「任一 / 全部」的区别说明，直接显示在二选一下面。
     *
     * 光写两个词不够：现场不少人把「全部标签」理解成「所有标签里的人」，
     * 而它其实是**交集**（同时具备）。一句话说清命中规则，比加图标有用。
     */
    fun modeHint(mode: String): String = when (mode) {
        MODE_ALL -> "同时具备所选的全部标签才会出现在列表里"
        else -> "命中其中任意一个标签就会出现在列表里"
    }

    /** 弹窗里「已选 N 项」的汇总行 */
    fun selectionCountText(count: Int): String =
        if (count <= 0) "未选择标签" else "已选 $count 项"

    /**
     * 把勾选结果按**字典顺序**归一化。
     *
     * 为什么要归一：`PersonQuery.cacheKey` 用 `tagIds.joinToString("-")` 拼缓存键，
     * 而勾选顺序取决于用户点的先后。同一个组合（低保 + 独居）先点 A 再点 B、
     * 与先点 B 再点 A 会得到两个不同的缓存键——白丢一次缓存，还得重新请求。
     * 归一之后「组合相同 → 键相同」。
     *
     * 字典里没有的 id 排在末尾并保留：它可能是从工作台带过来的筛选条件，
     * 用户在本机看不见它，也不该因为一次「打开弹窗再确定」就把它悄悄丢掉。
     */
    fun orderedSelection(ids: Collection<Int>, options: List<TagDto>): List<Int> {
        val wanted = ids.toSet()
        val known = options.map { it.id }.filter { it in wanted }.distinct()
        val unknown = ids.filter { id -> options.none { it.id == id } }.distinct()
        return known + unknown
    }
}
