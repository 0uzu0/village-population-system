package com.village.population.data.remote.dto

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * 家庭列表项（GET /families 的每一行）。
 *
 * 与 [FamilyDetailDto] 一样，这个接口是 `SELECT f.*` 出来的原始行，
 * 键全是**下划线**（family_no / head_name / member_count…），
 * 所以这里必须逐个写 @SerialName。
 *
 * 为什么不复用 [FamilyDetailDto]：列表行比详情轻得多——没有 members、
 * 没有 dissolved/activeMemberCount（那两个是详情接口算出来塞进去的驼峰字段）。
 * 硬塞同一个类会让列表行的解析全程吃默认值，出问题时分不清「接口没给」
 * 还是「字段名对不上」。
 */
@Serializable
data class FamilyListItemDto(
    val id: Int = 0,
    @SerialName("family_no") val familyNo: String? = null,
    val address: String? = null,
    @SerialName("grid_id") val gridId: Int? = null,
    @SerialName("grid_name") val gridName: String? = null,
    @SerialName("head_person_id") val headPersonId: Int? = null,
    /** 户主姓名。整户的户主档案异常时可能为 null（LEFT JOIN person 不中） */
    @SerialName("head_name") val headName: String? = null,
    /** 户主的人员状态（NORMAL/MOVED_OUT/DEAD…），中文转换走 PersonText.status */
    @SerialName("head_status") val headStatus: String? = null,
    /** 在册成员数：后端用子查询现算的，不是 family 表的一列 */
    @SerialName("member_count") val memberCount: Int = 0,
)
