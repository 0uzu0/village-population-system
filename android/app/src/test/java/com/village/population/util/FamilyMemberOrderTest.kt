package com.village.population.util

import com.village.population.data.remote.dto.FamilyMemberDto
import com.village.population.data.remote.dto.FamilyMemberPersonDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

/**
 * 同户成员展示顺序的测试。
 *
 * 顺序的权威在后端（`ORDER BY fm.is_householder DESC, fm.id`），所以这里的正常用例
 * 全都是**恒等变换**——测它们是为了防止有人日后「顺手」在客户端加一层按年龄排序。
 * 真正有行为的只有一条：响应万一乱序时，户主必须被提到最前。干部站在门口
 * 第一个要核对的人就是户主，他混在成员中间等于这一屏没排过序。
 */
class FamilyMemberOrderTest {

    private fun member(id: Int, head: Boolean = false, relation: String? = null) = FamilyMemberDto(
        memberId = id,
        relation = relation,
        isHouseholder = head,
        person = FamilyMemberPersonDto(id = id, name = "成员$id"),
    )

    private fun ids(list: List<FamilyMemberDto>) = list.map { it.memberId }

    @Test
    fun `后端已按户主置顶时顺序不变`() {
        val list = listOf(member(10, head = true, relation = "HEAD"), member(11), member(12))
        assertEquals(listOf(10, 11, 12), ids(FamilyMemberOrder.sortMembers(list)))
    }

    @Test
    fun `响应乱序时户主被提到最前`() {
        val list = listOf(member(11), member(12), member(10, head = true, relation = "HEAD"))
        assertEquals(listOf(10, 11, 12), ids(FamilyMemberOrder.sortMembers(list)))
    }

    @Test
    fun `其余成员保持入册先后_不按年龄重排`() {
        // 入册先后由 memberId 体现（后端按 fm.id 排）。年龄只影响第二行文字，
        // 不该影响位置——否则同一个户两次打开顺序不同，翻着找人对不上号
        val list = listOf(
            member(10, head = true),
            member(11).copy(person = FamilyMemberPersonDto(id = 11, name = "成员11", birthDate = "1950-01-01")),
            member(12).copy(person = FamilyMemberPersonDto(id = 12, name = "成员12", birthDate = "2020-01-01")),
        )
        assertEquals(listOf(10, 11, 12), ids(FamilyMemberOrder.sortMembers(list)))
    }

    @Test
    fun `没有户主时保持原顺序_不凭空指定户主`() {
        // LEFT JOIN 不中或脏数据：替系统挑一个户主，会让「这户的户主是谁」多出一个答案
        val list = listOf(member(11), member(12), member(13))
        assertEquals(listOf(11, 12, 13), ids(FamilyMemberOrder.sortMembers(list)))
    }

    @Test
    fun `多个户主标记时保持它们之间的相对顺序`() {
        val list = listOf(member(11), member(20, head = true), member(12), member(21, head = true))
        assertEquals(listOf(20, 21, 11, 12), ids(FamilyMemberOrder.sortMembers(list)))
    }

    @Test
    fun `全员都带户主标记时不重排`() {
        val list = listOf(member(11, head = true), member(12, head = true))
        assertEquals(listOf(11, 12), ids(FamilyMemberOrder.sortMembers(list)))
    }

    @Test
    fun `空列表与单人列表原样返回`() {
        val empty = emptyList<FamilyMemberDto>()
        val single = listOf(member(11))
        assertSame(empty, FamilyMemberOrder.sortMembers(empty))
        assertSame(single, FamilyMemberOrder.sortMembers(single))
    }
}
