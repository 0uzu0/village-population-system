package com.village.population.util

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import androidx.exifinterface.media.ExifInterface
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * 现场照片水印。
 *
 * 为什么要把时间/人员烧进像素，而不是随上传参数一起传：这些照片的用途是交差、
 * 打印、甚至被转发到群里。元数据一旦离开本系统就没人认了，事后谁也说不清这张
 * 照片是什么时候、在谁家拍的。烧进像素才跟图一起走。
 *
 * 画不出来不能拦着人家上传——水印是增强，不是前置条件，所以这里所有失败路径
 * 都返回 false 而不是抛异常。耗时操作（解码/写盘）由调用方放到 IO 线程。
 */
object PhotoWatermark {

    /** 最大边。原图动辄 4000px，一张 ARGB_8888 全解码就是几十 MB，低端机直接 OOM */
    private const val MAX_EDGE = 1920

    /** 90 足够看清人脸，再高只是把离线暂存目录撑大 */
    private const val JPEG_QUALITY = 90

    private val TIME_FORMAT = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.CHINA)

    /**
     * 就地给 [file] 打水印，成功返回 true。
     *
     * [village]/[name] 拿不到时只画时间 + 位置占位——半行水印也比没有强，至少证明
     * 「什么时候拍的、有没有采到坐标」。
     */
    fun apply(
        file: File,
        capturedAt: Long,
        village: String?,
        name: String?,
        lat: Double? = null,
        lng: Double? = null,
    ): Boolean {
        if (!file.isFile || file.length() <= 0L) return false
        val bitmap = decodeUpright(file) ?: return false
        return try {
            val timeLine = TIME_FORMAT.format(Date(capturedAt))
            val ownerLine = listOfNotNull(
                village?.trim()?.takeIf { it.isNotEmpty() },
                name?.trim()?.takeIf { it.isNotEmpty() },
            ).joinToString("·")
            val locationLine = readGpsLine(file) ?: formatCoordinates(lat, lng) ?: "经纬度: 未获取"
            val marked = draw(bitmap, timeLine, ownerLine, locationLine)
            writeJpeg(marked, file)
        } catch (e: Throwable) {
            // 连 OutOfMemory 都兜住：水印画坏了最多是没水印，原图还在，照传
            false
        } finally {
            if (!bitmap.isRecycled) bitmap.recycle()
        }
    }

    /** 从 EXIF 读 GPS，系统相机是否写入取决于设备/设置；读不到就返回 null */
    private fun readGpsLine(file: File): String? = runCatching {
        val exif = ExifInterface(file.absolutePath)
        val lat = exif.getLatLong()?.takeIf { !it[0].isNaN() && !it[1].isNaN() }
        lat?.let { formatCoordinates(it[0], it[1]) }
    }.getOrNull()

    /** 十进制度保留 6 位小数即可（约 0.1 米），再长只会把水印撑到图片外面 */
    private fun formatCoordinates(lat: Double?, lng: Double?): String? {
        if (lat == null || lng == null) return null
        if (lat.isNaN() || lng.isNaN() || abs(lat) > 90.0 || abs(lng) > 180.0) return null
        return "%.6f, %.6f".format(Locale.US, lat, lng)
    }

    /** 解码并按 EXIF 摆正。相机竖拍出来的 JPEG 像素其实是横的，靠 EXIF 标记转正 */
    private fun decodeUpright(file: File): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        val options = BitmapFactory.Options().apply {
            inSampleSize = sampleSizeFor(bounds.outWidth, bounds.outHeight)
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = BitmapFactory.decodeFile(file.absolutePath, options) ?: return null
        val rotated = rotateByExif(decoded, readOrientation(file))
        if (rotated !== decoded && !decoded.isRecycled) decoded.recycle()
        val scaled = scaleDown(rotated)
        if (scaled !== rotated && !rotated.isRecycled) rotated.recycle()
        return scaled
    }

    /**
     * 采样到「最大边不超过 2×MAX_EDGE」再精确缩放。
     * 一步到位地直接缩到 1920 会让解码阶段的峰值内存仍然按原图算。
     */
    private fun sampleSizeFor(width: Int, height: Int): Int {
        var sample = 1
        while (max(width, height) / (sample * 2) >= MAX_EDGE * 2) sample *= 2
        return sample
    }

    private fun readOrientation(file: File): Int = runCatching {
        ExifInterface(file.absolutePath)
            .getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)

    private fun rotateByExif(source: Bitmap, orientation: Int): Bitmap {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                matrix.postRotate(90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                matrix.postRotate(270f)
                matrix.postScale(-1f, 1f)
            }
            else -> return source
        }
        return runCatching {
            Bitmap.createBitmap(source, 0, 0, source.width, source.height, matrix, true)
        }.getOrDefault(source)
    }

    private fun scaleDown(source: Bitmap): Bitmap {
        val longest = max(source.width, source.height)
        if (longest <= MAX_EDGE) return source
        val ratio = MAX_EDGE.toFloat() / longest
        val targetWidth = max(1, (source.width * ratio).roundToInt())
        val targetHeight = max(1, (source.height * ratio).roundToInt())
        return runCatching {
            Bitmap.createScaledBitmap(source, targetWidth, targetHeight, true)
        }.getOrDefault(source)
    }

    /** 右下角三行白字 + 半透明黑底。字号按短边取比例，横竖拍看起来才是同一个视觉重量 */
    private fun draw(source: Bitmap, timeLine: String, ownerLine: String, locationLine: String): Bitmap {
        val target = if (source.isMutable) {
            source
        } else {
            source.copy(Bitmap.Config.ARGB_8888, true) ?: source
        }
        val canvas = Canvas(target)
        val width = target.width.toFloat()
        val height = target.height.toFloat()

        val textSize = max(20f, min(width, height) * 0.034f)
        val padding = textSize * 0.6f
        val margin = textSize * 0.8f
        val lineGap = textSize * 0.35f

        val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            this.textSize = textSize
            typeface = Typeface.DEFAULT_BOLD
        }
        val lines = listOf(timeLine, ownerLine, locationLine).filter { it.isNotEmpty() }
        if (lines.isEmpty()) return target

        val lineHeight = textSize + lineGap
        val textWidth = lines.maxOf { textPaint.measureText(it) }
        val boxWidth = min(textWidth + padding * 2, width)
        val boxHeight = lineHeight * lines.size - lineGap + padding * 2
        val right = width - margin
        val bottom = height - margin
        val box = RectF(
            max(0f, right - boxWidth),
            max(0f, bottom - boxHeight),
            right,
            bottom,
        )

        val background = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.argb(150, 0, 0, 0)
        }
        val radius = textSize * 0.4f
        canvas.drawRoundRect(box, radius, radius, background)

        // 文字从盒子内边距处起排；用 fontMetrics 而不是靠 textSize 猜基线，
        // 否则不同字体的字会偏出盒子
        val metrics = textPaint.fontMetrics
        var baseline = box.top + padding - metrics.ascent
        lines.forEach { line ->
            canvas.drawText(line, box.left + padding, baseline, textPaint)
            baseline += lineHeight
        }
        return target
    }

    /**
     * 先写临时文件再改名。拍照当场断电、或用户划掉应用，都不会留下半张能打开但
     * 缺一半像素的坏图——那才是真正救不回来的损失。
     */
    private fun writeJpeg(bitmap: Bitmap, target: File): Boolean {
        val tmp = File(target.parentFile, "${target.name}.wm.tmp")
        val compressed = runCatching {
            FileOutputStream(tmp).use { out ->
                bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
            }
        }.getOrDefault(false)
        if (!compressed || tmp.length() <= 0L) {
            tmp.delete()
            return false
        }
        if (tmp.renameTo(target)) return true
        // rename 在某些存储上不允许覆盖已存在文件，退一步先删再改名
        target.delete()
        val renamed = tmp.renameTo(target)
        if (!renamed) tmp.delete()
        return renamed
    }
}
