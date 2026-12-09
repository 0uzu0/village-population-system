package com.village.population.util

import com.village.population.data.remote.dto.TagDto
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * 「人员标签」筛选文案的测试。
 *
 * 为什么值得测：这一层最典型的失败不是崩溃，而是**筛选行上的字说不清自己筛了什么**——
 * 明明只选了一个「低保对象」，chip 上却写着「标签 1 项」；或者选了三个标签，
 * chip 被三个标签名撑到换行，把「重置」挤出屏幕。这类问题在真机上极难复现：
 * 要凑出 7 个字的标签、要恰好点三个、还要看不同机型宽度。
 *
 * 另一个重点是**兜底**：标签字典没同步（新装机、从没联网）时，筛选条件仍可能
 * 从工作台带过来，此时 `options` 为空而 `tagIds` 非空。这时 chip 不能显示「标签」
 * ——一枚亮着对勾的 chip 写「标签」等于告诉用户「你没筛」，而列表确实被筛过了。
 */
class PersonTagTextTest {

    private val tags = listOf(
        TagDto(id = 1, name = "低保对象", code = "LOW_INCOME_PERSON", color = "#F76B15"),
        TagDto(id = 2, name = "独居老人", code = "LIVING_ALONE_ELDERLY", color = "#0E7C6B"),
        TagDto(id = 3, name = "残疾人", code = "DISABLED_PERSON", color = "#E5484D"),
        // 7 个字，专门用来测截断
        TagDto(id = 4, name = "特困供养人员家庭", code = "EXTREMELY_POOR", color = "#7C5CFF"),
    )

    // ---------------- chipText：未选 ----------------

    @Test
    fun `未选任何标签时 chip 显示维度名`() {
        assertEquals("标签", PersonTagText.chipText(emptyList(), tags))
    }

    @Test
    fun `未选任何标签且字典为空时 chip 仍显示维度名`() {
        assertEquals("标签", PersonTagText.chipText(emptyList(), emptyList()))
    }

    // ---------------- chipText：选 1 个 ----------------

    @Test
    fun `选一个标签时 chip 直接显示标签名`() {
        // 干部在村里最常筛的就是单一标签，显示「标签 1 项」等于没说
        assertEquals("低保对象", PersonTagText.chipText(listOf(1), tags))
    }

    @Test
    fun `选一个超过六个字的标签时截断到六个字`() {
        // 「特困供养人员家庭」7 个字 → 保留前 6 个，不补省略号（与「按村庄」chip 一致）
        assertEquals("特困供养人员", PersonTagText.chipText(listOf(4), tags))
    }

    @Test
    fun `选一个恰好六个字的标签时不截断`() {
        val sixChars = listOf(TagDto(id = 9, name = "六个字标签名", code = "SIX"))
        assertEquals("六个字标签名", PersonTagText.chipText(listOf(9), sixChars))
    }

    @Test
    fun `标签名首尾带空格时先 trim 再截断`() {
        val padded = listOf(TagDto(id = 5, name = "  低保对象  ", code = "LOW_INCOME_PERSON"))
        assertEquals("低保对象", PersonTagText.chipText(listOf(5), padded))
    }

    // ---------------- chipText：选 2 个及以上 ----------------

    @Test
    fun `选两个标签时 chip 显示项数`() {
        // 两个标签名连起来会把筛选行挤爆，必须收成数字
        assertEquals("标签 2 项", PersonTagText.chipText(listOf(1, 2), tags))
    }

    @Test
    fun `选三个标签时 chip 显示项数`() {
        assertEquals("标签 3 项", PersonTagText.chipText(listOf(1, 2, 3), tags))
    }

    @Test
    fun `重复的标签 id 只算一个`() {
        // 去重后只有一个，所以走「显示标签名」而不是「标签 2 项」
        assertEquals("低保对象", PersonTagText.chipText(listOf(1, 1), tags))
    }

    // ---------------- chipText：字典缺失 / id 对不上时的兜底 ----------------

    @Test
    fun `选中的 id 不在字典里时退成项数而不是维度名`() {
        // 本机没有标签字典（新装机从没联网），但筛选条件从工作台带了过来。
        // 显示「标签」会让一枚亮着对勾的 chip 看起来像没筛过，列表却确实少了人
        assertEquals("标签 1 项", PersonTagText.chipText(listOf(77), tags))
    }

    @Test
    fun `字典为空且选中一个 id 时退成项数`() {
        assertEquals("标签 1 项", PersonTagText.chipText(listOf(1), emptyList()))
    }

    @Test
    fun `部分 id 不在字典里时仍按总数显示项数`() {
        // 一个标签已被后端删除（id 99），另外两个还在：项数按用户实际选的算
        assertEquals("标签 3 项", PersonTagText.chipText(listOf(1, 2, 99), tags))
    }

    @Test
    fun `标签名为空字符串时退成项数`() {
        val blank = listOf(TagDto(id = 6, name = "   ", code = "BLANK"))
        assertEquals("标签 1 项", PersonTagText.chipText(listOf(6), blank))
    }

    // ---------------- countText / selectionCountText ----------------

    @Test
    fun `项数文案是标签 N 项`() {
        assertEquals("标签 5 项", PersonTagText.countText(5))
    }

    @Test
    fun `弹窗汇总行未选时说明未选择`() {
        assertEquals("未选择标签", PersonTagText.selectionCountText(0))
    }

    @Test
    fun `弹窗汇总行显示已选几项`() {
        assertEquals("已选 3 项", PersonTagText.selectionCountText(3))
    }

    // ---------------- modeLabel ----------------

    @Test
    fun `ANY 显示为任一标签`() {
        assertEquals("任一标签", PersonTagText.modeLabel("ANY"))
    }

    @Test
    fun `ALL 显示为全部标签`() {
        assertEquals("全部标签", PersonTagText.modeLabel("ALL"))
    }

    @Test
    fun `未知 mode 回退到任一标签`() {
        // 后端 personQuery.ts 是 `q.tagMode === 'ALL' ? 'ALL' : 'ANY'`，
        // 离线索引 PersonIndex.kt 同样只认 ALL —— 文案必须跟着实际口径走
        assertEquals("任一标签", PersonTagText.modeLabel("SOME"))
        assertEquals("任一标签", PersonTagText.modeLabel(""))
        assertEquals("任一标签", PersonTagText.modeLabel("all"))
    }

    // ---------------- modeHint ----------------

    @Test
    fun `ALL 的说明讲交集`() {
        assertEquals("同时具备所选的全部标签才会出现在列表里", PersonTagText.modeHint("ALL"))
    }

    @Test
    fun `ANY 的说明讲并集`() {
        assertEquals("命中其中任意一个标签就会出现在列表里", PersonTagText.modeHint("ANY"))
    }

    @Test
    fun `未知 mode 的说明回退到并集`() {
        assertEquals(PersonTagText.modeHint("ANY"), PersonTagText.modeHint("whatever"))
    }

    // ---------------- pickerTitle ----------------

    @Test
    fun `弹窗标题是按人员标签筛选`() {
        assertEquals("按人员标签筛选", PersonTagText.pickerTitle())
    }

    // ---------------- orderedSelection ----------------

    @Test
    fun `勾选结果按字典顺序归一化`() {
        // 先点「残疾人」再点「低保对象」，归一后顺序固定为字典顺序，
        // PersonQuery.cacheKey 才不会因为点的先后不同而算出两个键
        assertEquals(listOf(1, 3), PersonTagText.orderedSelection(listOf(3, 1), tags))
    }

    @Test
    fun `字典里没有的 id 排在末尾且保留`() {
        // 从工作台带过来的标签在本机看不见，不该因为「打开弹窗再确定」就丢掉
        assertEquals(listOf(1, 99), PersonTagText.orderedSelection(listOf(99, 1), tags))
    }

    @Test
    fun `归一化会去重`() {
        assertEquals(listOf(2), PersonTagText.orderedSelection(listOf(2, 2), tags))
    }

    @Test
    fun `空选择归一化后仍为空`() {
        assertEquals(emptyList<Int>(), PersonTagText.orderedSelection(emptyList(), tags))
    }
}
