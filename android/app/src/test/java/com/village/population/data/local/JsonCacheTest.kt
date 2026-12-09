package com.village.population.data.local

import com.village.population.data.remote.AppJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/**
 * 离线 JSON 缓存的键映射与容错。
 *
 * 这一层最贵的故障不是崩溃，而是**静默串味**：缓存键在落到文件名时要经过
 * 「替换非法字符 + 截断」，早期实现只做这两步，于是含中文的筛选条件
 * （`persons:keyword=张` / `persons:keyword=李`）会被压成同一个名字，
 * 两个筛选共用一份缓存——用户切了条件却看到上一次的结果，不报错、不崩溃，
 * 只在特定输入组合下出现。所以下面第一条就是冲着这个回归写的。
 *
 * 其余用例守着「读不出来不能崩」：缓存文件可能被外部工具改坏、写一半被
 * 杀进程、或残留下 .tmp，这些都必须降级为「没有缓存」而不是抛异常。
 */
class JsonCacheTest {

    /** 返回缓存与它的目录：目录要单独拿住，才能模拟外部把文件改坏 */
    private fun newCache(): Pair<JsonCache, File> {
        val dir = Files.createTempDirectory("json-cache-test").toFile()
        return JsonCache(dir, AppJson) to dir
    }

    private fun File.jsonFiles(): List<File> =
        requireNotNull(listFiles()) { "缓存目录不可读" }.filter { it.name.endsWith(".json") }

    @Test
    fun `含中文的不同筛选条件不会共用同一份缓存`() {
        val (cache, _) = newCache()
        cache.put("persons:keyword=张", "张三的数据")
        cache.put("persons:keyword=李", "李四的数据")

        assertEquals("张三的数据", cache.get<String>("persons:keyword=张")?.value)
        assertEquals("李四的数据", cache.get<String>("persons:keyword=李")?.value)
    }

    @Test
    fun `仅在尾部不同的超长键不会因截断而碰撞`() {
        val (cache, _) = newCache()
        val prefix = "persons:page=1&size=20&keyword=" + "x".repeat(200)
        cache.put("${prefix}A", "前半部分结果")
        cache.put("${prefix}B", "后半部分结果")

        assertEquals("前半部分结果", cache.get<String>("${prefix}A")?.value)
        assertEquals("后半部分结果", cache.get<String>("${prefix}B")?.value)
    }

    @Test
    fun `同一个键始终映射到同一个文件`() {
        val (cache, dir) = newCache()
        cache.put("dashboard", "指标")
        assertEquals(1, dir.jsonFiles().size)

        cache.put("dashboard", "指标已更新")
        assertEquals(1, dir.jsonFiles().size)
        assertEquals("指标已更新", cache.get<String>("dashboard")?.value)
    }

    @Test
    fun `写入后能读回值与保存时间`() {
        val (cache, _) = newCache()
        val before = System.currentTimeMillis()
        cache.put("persons:p1", "第一页")

        val entry = cache.get<String>("persons:p1")
        assertNotNull(entry)
        assertEquals("第一页", entry!!.value)
        assertTrue("保存时间应落在写入之后", entry.savedAt >= before)
    }

    @Test
    fun `文件内容损坏时返回 null 而不是抛异常`() {
        val (cache, dir) = newCache()
        cache.put("persons:p1", "第一页")
        dir.jsonFiles().single().writeText("{ 这不是合法 JSON")

        assertNull(cache.get<String>("persons:p1"))
    }

    @Test
    fun `残留的 tmp 文件不影响读取`() {
        val (cache, dir) = newCache()
        cache.put("persons:p1", "第一页")
        val target = dir.jsonFiles().single()
        File(target.parentFile, target.name + ".tmp").writeText("半截写入")

        assertEquals("第一页", cache.get<String>("persons:p1")?.value)
    }

    @Test
    fun `remove 只删对应键，clear 清空全部`() {
        val (cache, _) = newCache()
        cache.put("a", "1")
        cache.put("b", "2")

        cache.remove("a")
        assertNull(cache.get<String>("a"))
        assertEquals("2", cache.get<String>("b")?.value)

        cache.clear()
        assertNull(cache.get<String>("b"))
        assertEquals(0L, cache.sizeBytes())
    }

    @Test
    fun `文件名保留可读前缀，便于排查是哪个筛选条件`() {
        // 摘要后缀保证唯一，但前缀要能看出大概内容——出事时直接 ls 缓存目录就能定位
        val (cache, dir) = newCache()
        cache.put("persons:keyword=zhang", "x")
        val name = dir.jsonFiles().single().name
        assertTrue("文件名应含可读前缀，实际：$name", name.startsWith("persons_keyword_zhang-"))
        assertNotEquals("persons_keyword_zhang-.json", name)
    }
}
