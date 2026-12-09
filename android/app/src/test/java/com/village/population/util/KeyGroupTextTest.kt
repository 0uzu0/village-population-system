package com.village.population.util

import com.village.population.data.remote.dto.PersonDto
import com.village.population.data.remote.dto.PersonTagDto
import com.village.population.data.remote.dto.QuickGroupDto
import com.village.population.data.remote.dto.TagDto
import com.village.population.data.repository.FocusGroupQuery
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 重点人群屏「文案 + 能不能下钻」的测试。
 *
 * 为什么值得测：这一屏最典型的失败不是崩溃，而是**自相矛盾**——
 * 工作台卡片上写着「独居老人 3」，点进去却是空列表；或者卡片提示「暂无人员」，
 * 而页面又写「共 3 人」。根源是数字直接读 `group.count`，下钻却要先把标签名
 * 解析成标签 id（[FocusGroupQuery.build]），本机字典没同步时后者为空。
 *
 * 所以这里最重要的两个用例是「同一口径」和「缺字典时的行内提示」：
 * [KeyGroupText.canDrillDown] 必须与 [FocusGroupQuery.build] 给出同一个答案，
 * 页面才不会一边显示人数、一边悄悄点不动。
 */
class KeyGroupTextTest {

    private val tags = listOf(
        TagDto(id = 1, name = "中共党员", code = "PARTY_MEMBER", color = "#E5484D"),
        TagDto(id = 8, name = "低保对象", code = "LOW_INCOME_PERSON", color = "#F76B15"),
        TagDto(id = 10, name = "残疾人", code = "DISABLED_PERSON", color = "#0E7C6B"),
    )

    private fun group(
        label: String = "低保对象",
        code: String = "LOW_INCOME_PERSON",
        tagCodes: List<String> = listOf("LOW_INCOME_PERSON"),
        count: Int = 0,
        byAge: Boolean = false,
        minAge: Int? = null,
        maxAge: Int? = null,
    ) = QuickGroupDto(
        label = label,
        code = code,
        tagCodes = tagCodes,
        count = count,
        byAge = byAge,
        minAge = minAge,
        maxAge = maxAge,
    )

    private fun person(
        gender: String? = "FEMALE",
        age: Int? = null,
        birthDate: String? = null,
        idCard: String? = null,
        phone: String? = null,
        liveAddress: String? = null,
        tags: List<PersonTagDto> = emptyList(),
    ) = PersonDto(
        gender = gender,
        age = age,
        birthDate = birthDate,
        idCard = idCard,
        phone = phone,
        liveAddress = liveAddress,
        tags = tags,
    )

    @Test
    fun `解析不出分类时不能说「请选择分类」`() {
        // 专页里已经没有分类可点了（分类由工作台入口决定），再提示「请选择上方分类」
        // 等于让用户去找一个不存在的东西
        assertEquals("没有找到这个重点人群分类", KeyGroupText.NO_GROUP)
        assertFalse(KeyGroupText.NO_GROUP.contains("选择"))
    }

    @Test
    fun `缺字典的空态要给出自救动作`() {
        // 空态第一行说原因（drillDownHint 带分类名），第二行必须是能做的事
        assertTrue(KeyGroupText.RESOLVE_HINT_DESC.contains("联网同步"))
        assertTrue(KeyGroupText.RESOLVE_HINT_DESC.contains("工作台"))
    }

    @Test
    fun `加载中文案带分类名`() {
        assertEquals("加载独居老人…", KeyGroupText.loadingText(group(label = "独居老人", byAge = true, minAge = 60)))
    }

    @Test
    fun `空列表要说清是这一类没人_而不是加载失败`() {
        assertEquals("「独居老人」下暂无人员", KeyGroupText.emptyMessage(group(label = "独居老人")))
        assertEquals("有符合条件的在册人员后会显示在这里", KeyGroupText.EMPTY_DESCRIPTION)
    }

    @Test
    fun `表头带分类名与总数`() {
        assertEquals("低保对象 · 共 62 人", KeyGroupText.headerText(group(count = 62), 62))
        // 下钻后的 total 与卡片 count 是两次独立请求，可能不等（期间有人迁出）
        assertEquals("低保对象 · 共 61 人", KeyGroupText.headerText(group(count = 62), 61))
    }

    @Test
    fun `已全部加载文案`() {
        assertEquals("已全部加载", KeyGroupText.ALL_LOADED)
    }

    @Test
    fun `年龄类不需要标签字典也能下钻`() {
        // 老年人/未成年人是按出生日期算的，跟打没打标签无关
        assertTrue(KeyGroupText.canDrillDown(group(byAge = true, minAge = 60, tagCodes = emptyList()), emptyList()))
    }

    @Test
    fun `标签字典缺失时身份类不可下钻`() {
        // 这是最危险的一种：绝不能退化成「不加筛选的全村名单」
        assertFalse(KeyGroupText.canDrillDown(group(), emptyList()))
    }

    @Test
    fun `字典齐全时身份类可下钻`() {
        assertTrue(KeyGroupText.canDrillDown(group(), tags))
    }

    @Test
    fun `旧数据只回了code也能解析`() {
        // 后端还没升级、tagCodes 没下发时退回用 code——仍比不筛好
        assertTrue(KeyGroupText.canDrillDown(group(tagCodes = emptyList()), tags))
    }

    @Test
    fun `字典里没有这个code时不可下钻`() {
        assertFalse(KeyGroupText.canDrillDown(group(tagCodes = listOf("NOT_IN_DICT")), tags))
    }

    @Test
    fun `下钻判定与 FocusGroupQuery 同一口径`() {
        val cases = listOf(
            group() to tags,
            group() to emptyList(),
            group(byAge = true, minAge = 60, tagCodes = emptyList()) to emptyList(),
            group(tagCodes = emptyList()) to tags,
            group(tagCodes = listOf("NOT_IN_DICT")) to tags,
        )
        cases.forEach { (g, dict) ->
            assertTrue(
                "「${g.label}」的判定与 FocusGroupQuery.build 不一致",
                (FocusGroupQuery.build(g, dict) != null) == KeyGroupText.canDrillDown(g, dict),
            )
        }
    }

    @Test
    fun `缺字典的行内提示要给出自救动作`() {
        val hint = KeyGroupText.drillDownHint(group(label = "独居老人"))
        assertTrue("应点出分类名，实际是 $hint", hint.contains("「独居老人」"))
        assertTrue("应说明缺字典，实际是 $hint", hint.contains("标签字典"))
        assertTrue("应说明要联网同步，实际是 $hint", hint.contains("联网同步"))
    }

    @Test
    fun `性别年龄_服务端年龄优先`() {
        // 服务端算好的 age 与本地用生日现算可能差一天（时区），以服务端为准
        assertEquals("女 · 25 岁", KeyGroupText.genderAgeText(person(age = 25, birthDate = "2000-01-01")))
    }

    @Test
    fun `年龄缺失时显示问号而不是省略`() {
        // 这一屏就是按年龄筛出来的，年龄缺失说明数据有问题，得让人看见
        assertEquals("男 · ? 岁", KeyGroupText.genderAgeText(person(gender = "MALE")))
    }

    @Test
    fun `性别缺失时按男显示`() {
        // 与改造前一致（原逻辑是 else 分支），不在这次抽取里顺手改行为
        assertEquals("男 · ? 岁", KeyGroupText.genderAgeText(person(gender = null)))
    }

    @Test
    fun `第二行证件号与电话都展示`() {
        assertEquals(
            "330102195001011234 · 13800001111",
            KeyGroupText.idLine(person(idCard = "330102195001011234", phone = "13800001111")),
        )
    }

    @Test
    fun `没有电话时退到现住址`() {
        assertEquals("村东头 12 号", KeyGroupText.idLine(person(liveAddress = "村东头 12 号")))
    }

    @Test
    fun `电话与地址都有时只显示电话`() {
        // 二选一不是并列：这一行 maxLines = 1，两段都拼进去会把地址挤掉半截
        assertEquals(
            "13800001111",
            KeyGroupText.idLine(person(phone = "13800001111", liveAddress = "村东头 12 号")),
        )
    }

    @Test
    fun `电话是空白串时也退到现住址`() {
        // 历史导入里有 phone='' 而不是 NULL，不挡掉就会拼出一个「 · 村东头 12 号」
        assertEquals("村东头 12 号", KeyGroupText.idLine(person(phone = "  ", liveAddress = "村东头 12 号")))
    }

    @Test
    fun `三样都没有时给占位符`() {
        assertEquals("—", KeyGroupText.idLine(person()))
    }

    @Test
    fun `标签超过四个时折叠为加N`() {
        val five = (1..5).map { PersonTagDto(id = it, name = "标签$it") }
        assertEquals(4, KeyGroupText.visibleTags(five).size)
        assertEquals("+1", KeyGroupText.overflowTagText(five))
    }

    @Test
    fun `标签不超过四个时不出加N`() {
        val four = (1..4).map { PersonTagDto(id = it, name = "标签$it") }
        assertEquals(4, KeyGroupText.visibleTags(four).size)
        assertNull(KeyGroupText.overflowTagText(four))
        assertNull(KeyGroupText.overflowTagText(emptyList()))
    }
}
