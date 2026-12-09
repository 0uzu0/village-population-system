package com.village.population.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 家庭户「数据 → 展示文字」的测试。
 *
 * 为什么值得测：这一屏上的每一行字都是干部在门口当场要用的判断依据。
 * 「3 人」写成「0 人」、户主已迁出却没标出来、地址空了留一片白——
 * 界面都不会报错，但人会被数错、白跑一趟。这类映射是纯字符串拼接，
 * 测起来最便宜，也就最该测住。
 *
 * 另外钉住一条**刻意的选择**：0 人时仍然显示「0 人」，没有改成「暂无成员」。
 * 列表行这一格紧挨着户主姓名，多两个字会把姓名挤窄；真要解释「为什么一个人都没有」
 * 的地方是详情页（见 [FamilyText.NO_MEMBER_HINT]）。
 */
class FamilyTextTest {

    @Test
    fun `户主姓名缺失时降级为未指定户主`() {
        assertEquals("未指定户主", FamilyText.headName(null))
        assertEquals("未指定户主", FamilyText.headName(""))
        assertEquals("未指定户主", FamilyText.headName("   "))
        assertEquals("张德贵", FamilyText.headName("张德贵"))
    }

    @Test
    fun `成员数为零时仍写零人`() {
        // 不是「暂无成员」：后端 member_count 是现算的子查询，0 就是它的真实值
        assertEquals("0 人", FamilyText.memberCountText(0))
        assertEquals("3 人", FamilyText.memberCountText(3))
    }

    @Test
    fun `列表副行拼接户号与网格`() {
        assertEquals("户号 F-2024-001 · 一网格", FamilyText.listSubLine("F-2024-001", "一网格"))
        assertEquals("户号 F-2024-001", FamilyText.listSubLine("F-2024-001", null))
        assertEquals("一网格", FamilyText.listSubLine(null, "一网格"))
    }

    @Test
    fun `户号与网格都没有时副行整行不渲染`() {
        // null 而不是空串：调用方靠 null 决定这一行根本不画，画一行空白会把卡片撑高
        assertNull(FamilyText.listSubLine(null, null))
        assertNull(FamilyText.listSubLine("  ", ""))
    }

    @Test
    fun `地址为空时整行不渲染`() {
        assertNull(FamilyText.addressLine(null))
        assertNull(FamilyText.addressLine("   "))
        assertEquals("村东头 12 号", FamilyText.addressLine("村东头 12 号"))
    }

    @Test
    fun `户主迁出或死亡时才出户主状态标`() {
        // 必须带「户主」二字：这是户列表，只写「已迁出」会被读成整户迁走了
        assertEquals("户主已迁出", FamilyText.headStatusPill("MOVED_OUT"))
        assertEquals("户主已死亡", FamilyText.headStatusPill("DEAD"))
    }

    @Test
    fun `户主在册时不出状态标`() {
        // 在册是常态，常态不占视觉
        assertNull(FamilyText.headStatusPill("NORMAL"))
        assertNull(FamilyText.headStatusPill(null))
        assertNull(FamilyText.headStatusPill(""))
    }

    @Test
    fun `详情副行全空时给占位符`() {
        // 详情页没有「整行不渲染」的余地（头卡高度固定），只能用占位符
        assertEquals("—", FamilyText.detailSubLine(null, null))
        assertEquals("—", FamilyText.detailSubLine("  ", ""))
        assertEquals("户号 F-1 · 村东头 12 号", FamilyText.detailSubLine("F-1", "村东头 12 号"))
        assertEquals("户号 F-1", FamilyText.detailSubLine("F-1", null))
        assertEquals("村东头 12 号", FamilyText.detailSubLine(null, "村东头 12 号"))
    }

    @Test
    fun `户状态文案`() {
        assertEquals("已停用", FamilyText.statusText(true))
        assertEquals("在册", FamilyText.statusText(false))
    }

    @Test
    fun `成员区标题带人数`() {
        assertEquals("同户成员 3 人", FamilyText.memberSectionTitle(3))
        assertEquals("同户成员 0 人", FamilyText.memberSectionTitle(0))
    }

    @Test
    fun `户数与已显示全部的文案`() {
        assertEquals("共 0 户", FamilyText.totalText(0))
        assertEquals("共 128 户", FamilyText.totalText(128))
        assertEquals("已显示全部 128 户", FamilyText.allShownText(128))
    }

    @Test
    fun `关系以户主标记列为准`() {
        // is_householder 与 relation=HEAD 是两个来源（V029 就是在收拾这类不一致），
        // 界面上「谁是户主」只该有一个答案：认标记列
        assertEquals("户主", FamilyText.memberRelationLabel(true, "CHILD"))
        assertEquals("户主", FamilyText.memberRelationLabel(true, null))
        assertEquals("配偶", FamilyText.memberRelationLabel(false, "SPOUSE"))
        assertEquals("孙辈", FamilyText.memberRelationLabel(false, "GRANDCHILD"))
    }

    @Test
    fun `关系码认不出时原样显示而不是抹成成员`() {
        // 历史数据里混着中文关系，抹成「成员」会让人以为档案坏了
        assertEquals("儿媳", FamilyText.memberRelationLabel(false, "儿媳"))
    }

    @Test
    fun `关系码完全缺失时才落到成员`() {
        assertEquals("成员", FamilyText.memberRelationLabel(false, null))
        assertEquals("成员", FamilyText.memberRelationLabel(false, "   "))
    }

    @Test
    fun `性别年龄行_算不出年龄就整段省略`() {
        // 不写「? 岁」：成员行第二行本来就短，占位符比留白更费注意力
        assertEquals("女", FamilyText.memberGenderAgeText("FEMALE", null))
        assertEquals("男", FamilyText.memberGenderAgeText("MALE", "not-a-date"))
    }

    @Test
    fun `性别年龄都算不出时整行不渲染`() {
        assertEquals("", FamilyText.memberGenderAgeText(null, null))
    }

    @Test
    fun `能算出生日时年龄带岁字`() {
        val text = FamilyText.memberGenderAgeText("FEMALE", "2000-01-01")
        assertTrue("应以「女 · 」开头，实际是 $text", text.startsWith("女 · "))
        assertTrue("应以「岁」结尾，实际是 $text", text.endsWith(" 岁"))
    }

    @Test
    fun `姓名为空时给未命名`() {
        assertEquals("未命名", FamilyText.memberNameText(""))
        assertEquals("未命名", FamilyText.memberNameText("   "))
        assertEquals("李秀兰", FamilyText.memberNameText("李秀兰"))
    }
}
