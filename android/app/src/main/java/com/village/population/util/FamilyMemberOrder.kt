package com.village.population.util

import com.village.population.data.remote.dto.FamilyMemberDto

/**
 * 同户成员的展示顺序。
 *
 * 顺序的**权威在后端**：`GET /families/:id` 的成员查询是
 * `ORDER BY fm.is_householder DESC, fm.id`——户主置顶，其余按入册先后（fm.id）。
 * 客户端刻意不按年龄、不按关系码重排：村里认户靠的是「谁是户主、谁后进来的」，
 * 按年龄排会让同一个户两次打开顺序不同，翻着找人对不上号；而按关系码排又要求
 * 关系码齐全（历史数据里混着中文），排不出来的人会被甩到最后。
 *
 * 那这里为什么还要一个函数：把「户主在最前」这条不变式在客户端也钉住一次。
 * 后端顺序正常时它是**恒等变换**（不产生任何视觉变化）；只有响应真的乱序
 * （缓存里躺着旧格式、将来换了查询、或走别的数据源）时才兜住——否则户主会混在
 * 成员中间，而这恰好是干部站在门口第一个要核对的人。
 */
object FamilyMemberOrder {

    /**
     * 户主置顶，其余保持入参顺序（稳定排序）。
     *
     * 没有户主（LEFT JOIN 不中或脏数据）时原样返回：凭空挑一个人当户主，
     * 会让「这户的户主是谁」这件事在界面上凭空多出一个答案。
     * 有多个 `is_householder` 的脏数据时，它们之间的相对顺序同样不动。
     */
    fun sortMembers(members: List<FamilyMemberDto>): List<FamilyMemberDto> {
        if (members.size < 2) return members
        val heads = members.filter { it.isHouseholder }
        if (heads.isEmpty() || heads.size == members.size) return members
        return heads + members.filterNot { it.isHouseholder }
    }
}
