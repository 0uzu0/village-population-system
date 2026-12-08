package com.village.population.data.local

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStoreFile
import com.village.population.BuildConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/**
 * 设置库（DataStore）。
 *
 * ⚠️ 这里刻意不用 `by preferencesDataStore(name = ...)` 那个便捷委托：
 * 它无法配置 corruptionHandler，而**文件损坏时读取会直接抛 IOException**。
 * 真实场景里手机被强制断电、存储写满、覆盖安装时进程被杀，都可能让
 * village_settings.preferences_pb 变成半截文件——那时表现为
 * 「打开就闪退」，且用户无论如何重装才恢复。
 *
 * 现在损坏时自动替换为空配置（等于「服务器地址回默认、需要重新登录」），
 * 应用能正常启动，用户重新登录即可，不会崩。
 */
private val settingsScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

/**
 * DataStore 单例持有者。
 * 不能用 `Context.settingsDataStore by lazy { ... }`：委托的 lambda 里拿不到
 * Context receiver，而且同一个进程内必须**只有一份** DataStore 实例
 * （重复 create 会因「同文件多实例」抛 IllegalStateException）。
 */
private object SettingsDataStoreHolder {
    @Volatile
    private var store: DataStore<Preferences>? = null

    fun get(context: Context): DataStore<Preferences> =
        store ?: synchronized(this) {
            store ?: PreferenceDataStoreFactory.create(
                corruptionHandler = ReplaceFileCorruptionHandler { emptyPreferences() },
                scope = settingsScope,
                produceFile = {
                    context.applicationContext.preferencesDataStoreFile("village_settings")
                },
            ).also { store = it }
        }
}

private val Context.settingsDataStore: DataStore<Preferences>
    get() = SettingsDataStoreHolder.get(this)

/**
 * 本机设置（DataStore 持久化）。
 *
 * 只存三样东西：服务器地址、token、登录用户信息。业务数据一律不在这里——
 * 缓存走 [JsonCache]，待上传的写操作走 [OfflineQueue]。
 */
class SettingsStore(private val context: Context) {

    /**
     * 服务器地址的内存镜像。
     *
     * OkHttp 的拦截器是同步执行的，没法在里面 suspend 读 DataStore，
     * 所以这里维护一份 volatile 副本：启动时 [refreshCache] 装载，写入时同步更新。
     */
    @Volatile
    var baseUrlInMemory: String = BuildConfig.API_BASE_URL
        private set

    private object Keys {
        val BASE_URL = stringPreferencesKey("base_url")
        val TOKEN = stringPreferencesKey("token")
        val USER_JSON = stringPreferencesKey("user_json")
        val LAST_SYNC_AT = stringPreferencesKey("last_sync_at")
        // APK 更新代理地址（v2.8.0 新增）：空 = 直连 GitHub release
        val UPDATE_PROXY_URL = stringPreferencesKey("update_proxy_url")
    }

    /**
     * 服务器地址。没配置过时用打包时注入的默认值（`-PapiBaseUrl=...`），
     * 因此发到各村的包可以各自带一个默认地址，装完即用，不必人人手填。
     */
    val baseUrlFlow: Flow<String> = context.settingsDataStore.data.map { prefs ->
        prefs[Keys.BASE_URL]?.takeIf { it.isNotBlank() } ?: BuildConfig.API_BASE_URL
    }

    val tokenFlow: Flow<String?> = context.settingsDataStore.data.map { it[Keys.TOKEN] }
    val userJsonFlow: Flow<String?> = context.settingsDataStore.data.map { it[Keys.USER_JSON] }
    val lastSyncAtFlow: Flow<Long> = context.settingsDataStore.data.map { it[Keys.LAST_SYNC_AT]?.toLongOrNull() ?: 0L }

    suspend fun currentBaseUrl(): String = baseUrlFlow.first()

    /**
     * APK 更新代理地址（v2.8.0 新增）。
     *
     * 为什么做成可配置：旧版把第三方镜像 `https://v4.gh-proxy.org/` 硬编码进
     * UpdateRepository，等于默认替用户选了一个不可信的中转方——镜像一旦失效
     * 或被劫持，下载到的 APK 就可能被替换。改为「直连为主、代理可选」：
     * 默认空 = 直连 GitHub release；国内网络不佳的用户自行填写镜像地址后才走代理。
     */
    val updateProxyUrlFlow: Flow<String> = context.settingsDataStore.data.map { prefs ->
        prefs[Keys.UPDATE_PROXY_URL]?.takeIf { it.isNotBlank() } ?: ""
    }

    // 返回非空 String（空串表示直连）：ProfileScreen 的调用点
    // `runCatching { currentUpdateProxyUrl() }.getOrDefault("")` 直接赋给非空状态
    suspend fun currentUpdateProxyUrl(): String = updateProxyUrlFlow.first()

    /** 空值 / 空白一律落成空串 = 直连 GitHub */
    suspend fun saveUpdateProxyUrl(raw: String?) {
        context.settingsDataStore.edit { it[Keys.UPDATE_PROXY_URL] = raw?.trim().orEmpty() }
    }

    /** 冷启动时调用一次，把持久化的地址装进内存镜像 */
    suspend fun refreshCache() {
        baseUrlInMemory = currentBaseUrl()
    }

    suspend fun saveBaseUrl(url: String) {
        val normalized = normalize(url)
        context.settingsDataStore.edit { it[Keys.BASE_URL] = normalized }
        baseUrlInMemory = normalized
    }

    /** 恢复默认地址（打包时注入的那个） */
    suspend fun resetBaseUrl() {
        context.settingsDataStore.edit { it.remove(Keys.BASE_URL) }
        baseUrlInMemory = BuildConfig.API_BASE_URL
    }

    suspend fun saveSession(token: String, userJson: String) {
        context.settingsDataStore.edit {
            it[Keys.TOKEN] = token
            it[Keys.USER_JSON] = userJson
        }
    }

    suspend fun clearSession() {
        context.settingsDataStore.edit {
            it.remove(Keys.TOKEN)
            it.remove(Keys.USER_JSON)
        }
    }

    suspend fun markSynced(at: Long = System.currentTimeMillis()) {
        context.settingsDataStore.edit { it[Keys.LAST_SYNC_AT] = at.toString() }
    }

    companion object {
        /**
         * 补全协议与结尾斜杠。
         * 网格员抄地址时经常只写 `192.168.1.100:8080`——不补 http:// 会直接被 OkHttp 判为非法 URL，
         * 而错误信息（"Expected URL scheme 'http' or 'https'"）对用户毫无意义。
         */
        fun normalize(raw: String): String {
            var value = raw.trim()
            if (value.isEmpty()) return value
            if (!value.startsWith("http://", true) && !value.startsWith("https://", true)) {
                value = "http://$value"
            }
            if (!value.endsWith("/")) value += "/"
            return value
        }
    }
}
