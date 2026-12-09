package com.village.population.util

/**
 * 家庭户「数据 → 展示文字」的映射。
 *
 * 为什么值得单独一层：这些字符串是村干部在手机上唯一能看到的结论——户主是谁、
 * 这户还剩几口人、地址在哪。原先它们内联在 FamilyListScreen / FamilyDetailScreen 的
 * Composable 里，跟着 Compose 一起就没法测；搬出来之后，「后端给了什么字段、
 * 界面就该出现哪几个字」这条规则可以直接用单元测试钉住（见 FamilyTextTest）。
 *
 * 只做映射：颜色、字号、排版留在 Screen 里。映射里出现 Color/dp 就等于把 Compose
 * 又拖回来，这一层立刻失去可测性。
 */
object FamilyText {

    /**
     * 户主档案异常（LEFT JOIN person 不中）时的兜底。
     * 宁可显示「未指定户主」也不要留白：留白会被读成「这一行没渲染出来」，
     * 而真相是户数据有问题，两者要处理的事完全不同。
     */
    const val UNKNOWN_HEAD = "未指定户主"

    /** 户号与地址都没有时的占位。同样是为了把「没有值」和「没渲染」区分开 */
    const val EMPTY_VALUE = "—"

    /** 详情页成员区为空时的说明。列表行的 0 人不解释原因，这里才解释 */
    const val NO_MEMBER_HINT = "这一户没有在册成员"

    /** 成员姓名为空（历史导入数据）时的兜底，避免整行只剩一个胶囊 */
    const val UNNAMED_MEMBER = "未命名"

    /** 关系码缺失或认不出时的兜底。与「户主」并列，仍需要一个词占住胶囊 */
    const val PLAIN_MEMBER = "成员"

    /** 整户迁走/全户死亡后的户状态：详情仍打得开，但必须说清它不是「在册户」 */
    const val DISSOLVED = "已停用"
    const val ACTIVE = "在册"

    fun headName(raw: String?): String = raw?.takeIf { it.isNotBlank() } ?: UNKNOWN_HEAD

    /**
     * 成员数文案。
     *
     * 0 人也照样写「0 人」，**没有**改成「暂无成员」：后端 `member_count` 是现算的
     * 子查询，0 就是它的真实值；而列表行这一格紧挨着户主姓名，多两个字会把姓名挤窄。
     * 真要解释「为什么一个人都没有」的地方是详情页（见 [NO_MEMBER_HINT]）。
     */
    fun memberCountText(count: Int): String = "$count 人"

    /** 列表行第二行：户号 · 网格。两者都没有时返回 null —— 这一行整行不渲染 */
    fun listSubLine(familyNo: String?, gridName: String?): String? =
        listOfNotNull(
            familyNo?.takeIf { it.isNotBlank() }?.let { "户号 $it" },
            gridName?.takeIf { it.isNotBlank() },
        ).joinToString(" · ").takeIf { it.isNotEmpty() }

    /** 列表行第三行：地址。空地址不占一行，也不摆占位符——门牌号没有就是没有 */
    fun addressLine(address: String?): String? = address?.takeIf { it.isNotBlank() }

    /**
     * 户主状态标：整户仍在册、但户主本人已迁出/死亡时才有（在册时返回 null）。
     *
     * 必须带「户主」二字：这是**户**列表，只写「已迁出」会被读成整户迁走了；
     * 而整户迁走时这一行根本不会出现在列表里。加前缀把「谁的状态」说死。
     */
    fun headStatusPill(headStatus: String?): String? =
        PersonText.statusLabel(headStatus)?.let { "户主$it" }

    /** 详情头卡第二行：户号 · 地址，都没有时给占位符 */
    fun detailSubLine(familyNo: String?, address: String?): String =
        listOfNotNull(
            familyNo?.takeIf { it.isNotBlank() }?.let { "户号 $it" },
            address?.takeIf { it.isNotBlank() },
        ).joinToString(" · ").ifBlank { EMPTY_VALUE }

    /** 户状态。dissolved 时整户已停用，但详情仍可打开（见 [DISSOLVED]） */
    fun statusText(dissolved: Boolean): String = if (dissolved) DISSOLVED else ACTIVE

    fun memberSectionTitle(count: Int): String = "同户成员 $count 人"

    /** 列表顶部「共 N 户」：筛选后「到底有多少户」要随时看得见 */
    fun totalText(total: Int): String = "共 $total 户"

    /** 列表底部「已显示全部 N 户」 */
    fun allShownText(total: Int): String = "已显示全部 $total 户"

    /**
     * 成员行的关系胶囊。
     *
     * 户主优先认 `is_householder` 这一列，而不是 `relation == "HEAD"`：
     * 两者是不同来源（前者是 family_member 的标记列，后者是历史关系字段，
     * V029 的家庭对账就是在收拾这类不一致）。界面上「谁是户主」只该有一个答案。
     */
    fun memberRelationLabel(isHouseholder: Boolean, relation: String?): String =
        if (isHouseholder) "户主" else PersonText.relation(relation).ifBlank { PLAIN_MEMBER }

    /** 成员行第二行：性别 · 年龄。算不出年龄就整段省略，不写「? 岁」 */
    fun memberGenderAgeText(gender: String?, birthDate: String?): String =
        listOfNotNull(
            PersonText.gender(gender).takeIf { it.isNotBlank() },
            DateText.ageOf(birthDate)?.let { "$it 岁" },
        ).joinToString(" · ")

    fun memberNameText(name: String): String = name.ifBlank { UNNAMED_MEMBER }
}
