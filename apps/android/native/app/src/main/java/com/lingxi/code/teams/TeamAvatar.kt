package com.lingxi.code.teams

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import java.io.ByteArrayOutputStream
import java.io.InputStream

internal fun readTeamAvatar(input: InputStream, limit: Int = 20 * 1024 * 1024): ByteArray {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    while (true) {
        val count = input.read(buffer, 0, minOf(buffer.size, limit - output.size() + 1))
        if (count < 0) return output.toByteArray()
        require(count > 0 && count <= limit - output.size()) { "Invalid team avatar size" }
        output.write(buffer, 0, count)
    }
}

internal fun prepareTeamAvatar(input: InputStream): String {
    val bytes = readTeamAvatar(input)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    require(bounds.outWidth > 0 && bounds.outHeight > 0)
    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 1024) sample *= 2
    val options = BitmapFactory.Options().apply { inSampleSize = sample }
    val image = requireNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options))
    val side = minOf(image.width, image.height)
    val crop = Bitmap.createBitmap(image, (image.width - side) / 2, (image.height - side) / 2, side, side)
    val output = ByteArrayOutputStream()
    check(Bitmap.createScaledBitmap(crop, 96, 96, true).compress(Bitmap.CompressFormat.PNG, 100, output))
    return Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
}
