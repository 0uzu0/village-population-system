package com.village.population.util

import com.village.population.data.remote.dto.PersonDto
import com.village.population.data.remote.dto.PersonTagDto
import com.village.population.data.remote.dto.QuickGroupDto
import com.village.population.data.remote.dto.TagDto
import com.village.population.data.repository.FocusGroupQuery

/**
 * 重点人群屏的「数据 → 展示文字」与「能不能下钻」。
 *
 * 单独成层的原因：这一屏最容易出的不是崩溃，而是**自相矛盾**——分类胶囊上写着
 * 「独居老人 3」，点进去却是空列表；或者卡片提示「暂无人员」，而右上角又写「共 3 人」。
 * 根源是「数字」和「下钻条件」走了两条代码路径：数字直接读 `group.count`，
 * 下钻却要先把标签名解析成标签 id（[FocusGroupQuery.build]），字典没同步时后者为空。
 * 所以这里把两者放到同一层，并且让 [canDrillDown] 直接复用 [FocusGroupQuery.build]
 * 的判定——判定只有一个口径，文案才不可能和它打架。
 *
 * 只做映射与判定：不发请求、不持状态，Select 逻辑留在 ViewModel。
 */
object KeyGroupText {

    /**
     * 进页面却解析不出目标分类时的提示（工作台没带分类，或分类 code 不在字典里）。
     *
     * 页面内已经没有分类可切换了，所以不能说「请选择分类」——得说清「从哪来」。
     */
    const val NO_GROUP = "没有找到这个重点人群分类"

    /** 与 [drillDownHint] 搭配的第二行：告诉用户唯一能自救的动作 */
    const val RESOLVE_HINT_DESC = "联网同步一次标签字典后，从工作台重新点进这一类即可"

    /** 空列表的第二行。解释「为什么空」，否则空态会被当成加载失败 */
    const val EMPTY_DESCRIPTION = "有符合条件的在册人员后会显示在这里"

    /** 分页到底的说明。写「已全部加载」而不是留白，避免用户继续往下拉 */
    const val ALL_LOADED = "已全部加载"

    /** 证件号/电话/地址全空时的占位，保证卡片高度一致 */
    const val VALUE_PLACEHOLDER = "—"

    /** 成员卡上最多展示的标签数，再多会挤掉第二行的证件号 */
    const val MAX_TAGS = 4

    fun loadingText(group: QuickGroupDto): String = "加载${group.label}…"

    fun emptyMessage(group: QuickGroupDto): String = "「${group.label}」下暂无人员"

    fun headerText(group: QuickGroupDto, total: Int): String = "${group.label} · 共 $total 人"

    /**
     * 标签字典缺失导致无法下钻时的行内提示。
     *
     * 把「需要联网同步一次」写进提示里：这是本机唯一能自救的动作；
     * 只说「无法筛选」，干部会以为这组人本来就查不到。
     */
    fun drillDownHint(group: QuickGroupDto): String =
        "本机还没有标签字典（需要联网同步一次），暂时无法按「${group.label}」筛选"

    /**
     * 能否按该分组下钻。
     *
     * 直接问 [FocusGroupQuery.build]：它是真正拼查询的函数，这里另写一套
     * 「标签是否齐全」的判断，迟早会和它分叉（比如某天支持了多标签或按年龄混合）。
     * 年龄类分组（byAge）不需要标签字典，因此永远可下钻。
     */
    fun canDrillDown(group: QuickGroupDto, tags: List<TagDto>): Boolean =
        FocusGroupQuery.build(group, tags) != null

    /**
     * 性别 · 年龄。
     *
     * 年龄优先用服务端算好的 `age`，算不出来再用出生日期现算，都拿不到才写「?」——
     * 不写「0 岁」也不省略：这一屏是按年龄筛出来的（独居老人、高龄），
     * 年龄缺失本身就说明数据有问题，得让人看见。
     */
    fun genderAgeText(person: PersonDto): String {
        val gender = if (person.gender == "FEMALE") "女" else "男"
        val age = person.age ?: DateText.ageOf(person.birthDate)
        return "$gender · ${age ?: "?"} 岁"
    }

    /**
     * 第二行：证件号 + 「电话，没有电话才用现住址」。
     *
     * 电话和地址是**二选一**而不是并列：村里老人没手机很常见，地址往往就是唯一的联系线索；
     * 两样都塞进去会把这一行撑到换行（maxLines = 1），反而两头都看不全。
     * 三样都没有才给占位符——空行会让人以为这条记录没加载出来。
     */
    fun idLine(person: PersonDto): String =
        listOfNotNull(
            person.idCard?.takeIf { it.isNotBlank() },
            person.phone?.takeIf { it.isNotBlank() }
                ?: person.liveAddress?.takeIf { it.isNotBlank() },
        ).joinToString(" · ").ifBlank { VALUE_PLACEHOLDER }

    fun visibleTags(tags: List<PersonTagDto>): List<PersonTagDto> = tags.take(MAX_TAGS)

    /** 「+N」只在确实还有标签被藏起来时出现，否则返回 null 让调用方整块不渲染 */
    fun overflowTagText(tags: List<PersonTagDto>): String? =
        if (tags.size > MAX_TAGS) "+${tags.size - MAX_TAGS}" else null
}
