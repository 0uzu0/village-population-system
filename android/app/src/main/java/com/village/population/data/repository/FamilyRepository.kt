package com.village.population.data.repository

import com.village.population.data.local.JsonCache
import com.village.population.data.local.get
import com.village.population.data.local.put
import com.village.population.data.remote.ApiException
import com.village.population.data.remote.ApiExecutor
import com.village.population.data.remote.ApiService
import com.village.population.data.remote.dto.FamilyDetailDto
import com.village.population.data.remote.dto.FamilyListItemDto
import com.village.population.data.remote.dto.PageData
import java.io.IOException

/**
 * 家庭仓库。
 *
 * 移动端只用到「读」——一个户的详情、以及全村家庭户的列表。
 * 写入口（改户主、加减成员）刻意不做：这些操作要看清全户再动，
 * 手机上误点一下就把人从户里挪走，风险远大于收益。
 *
 * 读接口同样带缓存降级：入户时经常没信号，而「这户还有谁」是站在门口就要看的信息。
 */
class FamilyRepository(
    private val api: ApiService,
    private val exec: ApiExecutor,
    private val cache: JsonCache,
) {

    suspend fun detail(id: Int): Cached<FamilyDetailDto> {
        return try {
            val family = exec.data { api.family(id) }
            cache.put(key(id), family)
            Cached(family)
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            val hit = cache.get<FamilyDetailDto>(key(id)) ?: throw e
            Cached(hit.value, fromCache = true, savedAt = hit.savedAt)
        }
    }

    /**
     * 家庭列表（分页 + 关键字 + 网格过滤）。
     *
     * 与人员列表刻意不同：家庭**不做**离线缓存兜底——户数少、变化少，
     * 拿一份陈旧的户数去核对反而添乱；断网就报错，联网再看。
     * 人员列表为什么必须兜底（现场搜人是刚需）见 PersonRepository.list 的注释。
     */
    suspend fun list(query: FamilyQuery): Cached<PageData<FamilyListItemDto>> {
        val page = exec.page {
            api.families(
                page = query.page,
                pageSize = query.pageSize,
                keyword = query.keyword.takeIf { it.isNotBlank() },
                gridId = query.gridId,
            )
        }
        return Cached(page)
    }

    private fun key(id: Int) = "family:$id"
}

/**
 * 家庭列表查询条件。字段与 GET /families 的 zod query 一一对应：
 * keyword 模糊匹配 family_no 或户主姓名，gridId 按网格过滤。
 */
data class FamilyQuery(
    val page: Int = 1,
    val pageSize: Int = 20,
    val keyword: String = "",
    val gridId: Int? = null,
)
