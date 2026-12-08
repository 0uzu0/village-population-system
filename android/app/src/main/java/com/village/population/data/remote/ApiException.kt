package com.village.population.data.remote

import retrofit2.HttpException
import java.io.IOException

/**
 * 统一的接口异常。
 *
 * 后端有两套错误表达方式，这里都收敛到同一个类型：
 *  - 业务失败：HTTP 200 + `{ code: 401, message: "账号或密码错误" }`
 *  - 未匹配路由 / 中间件拒绝：真正的 HTTP 4xx/5xx，体里同样有 code/message
 * 调用方只需要 catch 这一个异常、display 它的 message。
 */
class ApiException(
    val code: Int,
    val errorCode: String? = null,
    override val message: String,
    val httpStatus: Int? = null,
) : IOException(message) {

    /**
     * 登录态失效。注意继承的是 IOException —— 这样 ViewModel 里
     * 「网络异常」和「业务异常」的分支可以只判 is ApiException / is IOException。
     */
    val isUnauthorized: Boolean
        get() = httpStatus == 401 || code == 401 ||
            errorCode == "UNAUTHORIZED" || errorCode == "INVALID_CREDENTIALS"

    /** 账号被停用：提示与「密码错」要分开，否则用户会反复试密码 */
    val isAccountDisabled: Boolean get() = errorCode == "ACCOUNT_DISABLED"

    /** 是否值得重试（离线队列据此决定是否重投） */
    val retryable: Boolean
        get() = !isUnauthorized && !isAccountDisabled && (httpStatus == null || httpStatus >= 500)

    /**
     * 行版本冲突（后端 row_version 乐观锁）。
     *
     * 只认 errorCode 不够：真正的 HTTP 409 走的是 HttpException 分支，
     * 早期版本这里把 errorCode 丢掉了，某些中间件也会把错误体压成只剩 message。
     * 所以再退一步认「409 + 后端那句独有的措辞」——后端其余 409 分别是
     * 身份证重复、标签互斥、幂等冲突，措辞都不同，不会误判。
     * 重试它没有意义：同样的旧 rowVersion 再发一次还是 409，必须让人来选。
     */
    val isVersionConflict: Boolean
        get() = errorCode == "VERSION_CONFLICT" ||
            (httpStatus == 409 && message.contains("已被他人修改"))
}

/** HTTP 错误体里两个有用的字段：message 给人看，errorCode 给程序判类型 */
internal data class ApiErrorBody(val message: String?, val errorCode: String?)

/** 把真正的 HTTP 错误体解析成 ApiException（体里的中文提示比「HTTP 500」有用得多） */
internal fun HttpException.toApiException(decode: (String) -> ApiErrorBody?): ApiException {
    val raw = runCatching { response()?.errorBody()?.string() }.getOrNull()
    val decoded = raw?.let { runCatching { decode(it) }.getOrNull() }
    return ApiException(
        code = code(),
        errorCode = decoded?.errorCode,
        message = decoded?.message?.takeIf { it.isNotBlank() } ?: "请求失败（HTTP ${code()}）",
        httpStatus = code(),
    )
}
