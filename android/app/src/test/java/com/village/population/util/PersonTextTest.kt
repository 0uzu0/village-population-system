package com.village.population.util

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * 人员字段的中文映射。
 *
 * 这里盯的是**编码泄漏**：映射表少一项时，界面上不会留空，而是把 `GRANDCHILD`
 * 这样的编码原样贴出来（见 PersonText.relation 的 passthrough）——看起来像系统坏了。
 * 后端 V028 已经把所有存量关系归一成八个码，前端的表就必须是八项。
 */
class PersonTextTest {

    @Test
    fun `与户主关系八项齐全，且顺序与 PC 端一致`() {
        assertEquals(
            listOf("HEAD", "SPOUSE", "CHILD", "CHILD_IN_LAW", "GRANDCHILD", "PARENT", "SIBLING", "OTHER"),
            PersonText.RELATIONS.map { it.first },
        )
    }

    @Test
    fun `孙辈与儿媳女婿不再是裸编码`() {
        assertEquals("孙辈", PersonText.relation("GRANDCHILD"))
        assertEquals("儿媳女婿", PersonText.relation("CHILD_IN_LAW"))
        assertEquals("兄弟姐妹", PersonText.relation("SIBLING"))
    }

    @Test
    fun `认不出的关系原样返回，不抹成空白`() {
        // Excel 导入的历史数据里混着中文，抹掉会让人以为档案坏了
        assertEquals("妻", PersonText.relation("妻"))
        assertEquals("", PersonText.relation(null))
    }

    @Test
    fun `性别编码转中文`() {
        assertEquals("男", PersonText.gender("MALE"))
        assertEquals("女", PersonText.gender("FEMALE"))
        assertEquals("", PersonText.gender(null))
    }

    @Test
    fun `优抚身份类别九项齐全，且与迁移 V036 一致`() {
        assertEquals(
            listOf(
                "DISABLED", "MARTYR_FAMILY", "MARTYR_DUTY_FAMILY", "MARTYR_ILLNESS_FAMILY",
                "DEMOBILIZED", "RETURNED_SICK", "COMBAT_PARTICIPANT", "RURAL_VETERAN_60", "MARTYR_CHILD",
            ),
            PersonText.PREFERENTIAL_IDENTITIES.map { it.first },
        )
        assertEquals("残疾军人", PersonText.preferential("DISABLED"))
        assertEquals("60周岁以上农村籍退役士兵", PersonText.preferential("RURAL_VETERAN_60"))
    }

    @Test
    fun `认不出的优抚身份类别原样返回，空值为空串`() {
        // 历史数据或手填的中文不能抹成空白（与 relation 同一原则）
        assertEquals("", PersonText.preferential(null))
        assertEquals("伤残人员", PersonText.preferential("伤残人员"))
    }

    @Test
    fun `入退伍时间按月显示为中文年月，认不出的值原样返回`() {
        assertEquals("1975年01月", PersonText.month("1975-01"))
        assertEquals("1978年03月", PersonText.month("1978-03"))
        assertEquals("", PersonText.month(null))
        assertEquals("", PersonText.month("  "))
        assertEquals("1975年1月", PersonText.month("1975年1月"))
    }
}
