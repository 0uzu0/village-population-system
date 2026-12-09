package com.village.population.data.remote.dto

import kotlinx.serialization.Serializable

/**
 * 离线整村包（`GET /api/persons/offline-bundle`）。
 *
 * 要点：包里的每条记录就是 [PersonDto]，和在线列表 / 详情接口同一个形状
 * （后端两条路由都过 `toPersonVO`），所以 App 端不需要第二套映射与第二套渲染——
 * 离线名单里点开一个人，字段和联网时一模一样，并且**带标签**（标签是后端单独批量查的，
 * 翻页拉列表时拿不到）。
 *
 * 与「翻页拉全量」的差别不是省了逻辑，而是省了几十次请求：
 * 7600 人按 200/页要 39 个来回，中途数据变更还会导致页与页之间口径漂移，
 * 最后落盘的是一份「拼接出来」的名单。一个请求是一张快照。
 */
@Serializable
data class OfflineBundleDto(
    /** 服务端实际返回的人数（正常情况下 = persons.size，硬顶 20000） */
    val total: Int = 0,
    /** 服务端生成时间（ISO8601）。界面用它显示「离线数据截至 …」，而不是手机下载完成的时间 */
    val generatedAt: String? = null,
    /**
     * 服务端是否因超出上限而截断了这个包。
     *
     * 这个字段存在的唯一理由是：**截断后的包和完整包长得一模一样**。
     * 早期上限 5000、本村实际约 7600 人，App 只会显示「共 5000 人」，
     * 干部拿这份名单下村，问到第 5001 个人才发现查不到，却以为是「系统里没有这个人」。
     * 后端现在超限会置 true，App 必须把它显示出来，而不是当成正常包落盘。
     * 老版本后端不返回该字段，默认 false（此时沿用「能拿多少是多少」的旧行为）。
     */
    val truncated: Boolean = false,
    val persons: List<PersonDto> = emptyList(),
)
