package com.village.population.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 表单校验规则测试（v2.10.0 退役与优抚新增项）。
 *
 * 这些规则是后端 `personSchema` / `assertVeteranDates` 的移动端镜像：
 * 本地先拦一遍是为了让网格员在弱网下立刻看到提示，而不是等一个来回之后才报错。
 * 两边口径必须一致——本地放行、后端拒绝，表单会卡在「保存失败」上。
 */
class FormRulesTest {

    @Test
    fun `入伍退伍时间允许为空`() {
        assertNull(FormRules.monthError("入伍时间", ""))
        assertNull(FormRules.monthError("入伍时间", "   "))
    }

    @Test
    fun `入伍退伍时间必须是 yyyy-MM`() {
        assertNull(FormRules.monthError("入伍时间", "1975-01"))
        assertNull(FormRules.monthError("退伍时间", "2000-12"))
        // 完整的 yyyy-MM-dd 也不接受：字段只到月
        assertTrue(FormRules.monthError("入伍时间", "1975-01-15")?.contains("yyyy-MM") == true)
        assertTrue(FormRules.monthError("入伍时间", "1975年01月")?.contains("yyyy-MM") == true)
        assertTrue(FormRules.monthError("入伍时间", "1975-1")?.contains("yyyy-MM") == true)
        // 格式对但月份不存在（后端 regex 拦不住，这里补上）
        assertTrue(FormRules.monthError("入伍时间", "1975-13")?.contains("月份") == true)
        assertTrue(FormRules.monthError("入伍时间", "1975-00")?.contains("月份") == true)
    }

    @Test
    fun `退伍时间不得早于入伍时间`() {
        assertNull(FormRules.veteranOrderError("1975-01", "1978-03"))
        assertNull(FormRules.veteranOrderError("1975-01", "1975-01"))
        // 任一项未填时不比较（与后端 assertVeteranDates 一致）
        assertNull(FormRules.veteranOrderError("", "1978-03"))
        assertNull(FormRules.veteranOrderError("1975-01", ""))
        assertEquals(
            "退伍时间不能早于入伍时间",
            FormRules.veteranOrderError("1978-03", "1975-01"),
        )
    }

    @Test
    fun `优抚身份类别长度上限 64`() {
        assertNull(FormRules.lengthError("系统内身份类别", "DISABLED", FormRules.PREFERENTIAL_MAX))
        assertTrue(
            FormRules.lengthError("系统内身份类别", "x".repeat(65), FormRules.PREFERENTIAL_MAX) != null,
        )
    }
}
