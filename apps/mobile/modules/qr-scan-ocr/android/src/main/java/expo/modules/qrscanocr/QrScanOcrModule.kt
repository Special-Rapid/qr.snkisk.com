package expo.modules.qrscanocr

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.io.ByteArrayOutputStream
import java.io.File
import android.graphics.Matrix
import android.net.Uri
import android.util.Base64
import androidx.exifinterface.media.ExifInterface
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val MAX_IMAGE_BYTES = 24L * 1024 * 1024
private const val MAX_IMAGE_PIXELS = 32_000_000L
private const val MAX_IMAGE_DIMENSION = 8192
private const val MAX_DECODE_DIMENSION = 2048
private const val MAX_DECODE_PIXELS = 2048L * 2048
private const val MAX_PREVIEW_BYTES = 3 * 1024 * 1024

class QrScanOcrModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("QrScanOcr")

    AsyncFunction("recognizeUrlText") { uriString: String, promise: Promise ->
      try {
        val bitmap = loadUprightBitmap(Uri.parse(uriString))
        val image = InputImage.fromBitmap(bitmap, 0)
        val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
        recognizer.process(image)
          .addOnSuccessListener { result ->
            val lines = result.textBlocks.flatMap { block -> block.lines }.mapNotNull { line ->
              line.boundingBox?.let { box ->
                mapOf(
                  "text" to line.text,
                  "x" to box.left,
                  "y" to box.top,
                  "width" to box.width(),
                  "height" to box.height()
                )
              }
            }
            recognizer.close()
            bitmap.recycle()
            promise.resolve(mapOf(
              "blocks" to lines,
              "width" to image.width,
              "height" to image.height,
            ))
          }
          .addOnFailureListener { error ->
            recognizer.close()
            bitmap.recycle()
            promise.reject("OCR_RECOGNITION_FAILED", error.message ?: "Text recognition failed.", error)
          }
      } catch (error: Exception) {
        promise.reject("OCR_IMAGE_UNAVAILABLE", error.message ?: "The captured image could not be read.", error)
      }
    }

    AsyncFunction("recognizeSharedImage") { uriString: String, promise: Promise ->
      try {
        val bitmap = loadUprightBitmap(Uri.parse(uriString))
        val image = InputImage.fromBitmap(bitmap, 0)
        val textRecognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
        val barcodeScanner = BarcodeScanning.getClient()
        val textTask = textRecognizer.process(image)
        val barcodeTask = barcodeScanner.process(image)
        Tasks.whenAllComplete(textTask, barcodeTask)
          .addOnCompleteListener {
            try {
              // Task.result throws for a failed recognizer. Keep the other recognizer's
              // successful result available, and always settle the JS promise.
              val textResult = if (textTask.isSuccessful) textTask.result else null
              val barcodeResult = if (barcodeTask.isSuccessful) barcodeTask.result else null
              if (textResult == null && barcodeResult == null) {
                val error = textTask.exception ?: barcodeTask.exception
                promise.reject("SHARED_IMAGE_RECOGNITION_FAILED", error?.message ?: "The shared image could not be recognized.", error)
                return@addOnCompleteListener
              }
              val blocks = textResult?.textBlocks?.flatMap { block -> block.lines }?.mapNotNull { line ->
                line.boundingBox?.let { box ->
                  mapOf("text" to line.text, "x" to box.left, "y" to box.top, "width" to box.width(), "height" to box.height())
                }
              } ?: emptyList()
              val barcodes = barcodeResult?.mapNotNull { barcode ->
                val value = barcode.rawValue ?: return@mapNotNull null
                barcode.boundingBox?.let { box ->
                  mapOf(
                    "data" to value,
                    "type" to (barcode.format.toString()),
                    "bounds" to mapOf("origin" to mapOf("x" to box.left, "y" to box.top), "size" to mapOf("width" to box.width(), "height" to box.height()))
                  )
                }
              } ?: emptyList()
              val previewUri = if (blocks.isNotEmpty() || barcodes.isNotEmpty()) boundedPreview(bitmap) else null
              promise.resolve(mapOf(
                "blocks" to blocks, "barcodes" to barcodes,
                "width" to image.width, "height" to image.height, "previewUri" to previewUri
              ))
            } catch (error: Exception) {
              promise.reject("SHARED_IMAGE_RECOGNITION_FAILED", error.message ?: "The shared image could not be recognized.", error)
            } finally {
              textRecognizer.close()
              barcodeScanner.close()
              bitmap.recycle()
            }
          }
      } catch (error: Exception) {
        promise.reject("SHARED_IMAGE_UNAVAILABLE", error.message ?: "The shared image could not be read.", error)
      }
    }

    AsyncFunction("consumeSharedImage") { token: String ->
      val context = appContext.reactContext ?: throw IllegalStateException("The app context is unavailable")
      ScreenCaptureStore.consume(context, token)?.toString()
        ?: throw IllegalArgumentException("The shared image is unavailable or has expired")
    }

    AsyncFunction("deleteSharedImage") { token: String ->
      val context = appContext.reactContext ?: throw IllegalStateException("The app context is unavailable")
      ScreenCaptureStore.delete(context, token)
    }

  }

  private fun boundedPreview(bitmap: Bitmap): String {
    val encoded = ByteArrayOutputStream()
    require(bitmap.compress(Bitmap.CompressFormat.JPEG, 82, encoded) && encoded.size() in 1..MAX_PREVIEW_BYTES) {
      "The image preview is unavailable"
    }
    return "data:image/jpeg;base64," + Base64.encodeToString(encoded.toByteArray(), Base64.NO_WRAP)
  }

  private fun loadUprightBitmap(uri: Uri): Bitmap {
    val context = appContext.reactContext ?: throw IllegalStateException("The app context is unavailable")
    require(uri.scheme == "file" && uri.authority.isNullOrEmpty()) { "A local image is required" }
    val path = uri.path ?: throw IllegalArgumentException("The captured image path is unavailable")
    val cache = context.cacheDir.canonicalFile
    val original = File(path).canonicalFile
    require(original.path.startsWith(cache.path + File.separator) && original.isFile &&
      original.length() in 1L..MAX_IMAGE_BYTES) { "The captured image is too large or unavailable" }

    val snapshot = File.createTempFile("qr-input-", ".img", cache)
    try {
      original.inputStream().buffered().use { input ->
        snapshot.outputStream().buffered().use { output ->
          val buffer = ByteArray(16 * 1024)
          var total = 0L
          while (true) {
            val count = input.read(buffer)
            if (count == -1) break
            total += count
            require(total <= MAX_IMAGE_BYTES) { "The captured image is too large" }
            output.write(buffer, 0, count)
          }
          require(total > 0) { "The captured image is unavailable" }
        }
      }
      return decodeUprightBitmap(snapshot)
    } finally {
      snapshot.delete()
    }
  }

  private fun decodeUprightBitmap(file: File): Bitmap {
    val path = file.path
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(path, bounds)
    val width = bounds.outWidth
    val height = bounds.outHeight
    require(width in 1..MAX_IMAGE_DIMENSION && height in 1..MAX_IMAGE_DIMENSION &&
      width.toLong() * height <= MAX_IMAGE_PIXELS) { "The captured image dimensions are unsupported" }

    var sample = 1
    while ((maxOf(width, height) + sample - 1) / sample > MAX_DECODE_DIMENSION) sample *= 2
    val orientation = ExifInterface(path).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    val source = BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample })
      ?: throw IllegalArgumentException("The captured image could not be read")
    if (source.width > MAX_DECODE_DIMENSION || source.height > MAX_DECODE_DIMENSION ||
      source.width.toLong() * source.height > MAX_DECODE_PIXELS) {
      source.recycle()
      throw IllegalArgumentException("The decoded image dimensions are unsupported")
    }
    val matrix = Matrix()
    when (orientation) {
      ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.setScale(-1f, 1f)
      ExifInterface.ORIENTATION_ROTATE_180 -> matrix.setRotate(180f)
      ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.setScale(1f, -1f)
      ExifInterface.ORIENTATION_TRANSPOSE -> {
        matrix.setRotate(90f)
        matrix.postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_ROTATE_90 -> matrix.setRotate(90f)
      ExifInterface.ORIENTATION_TRANSVERSE -> {
        matrix.setRotate(-90f)
        matrix.postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_ROTATE_270 -> matrix.setRotate(-90f)
    }
    if (matrix.isIdentity) return source
    try {
      val upright = Bitmap.createBitmap(source, 0, 0, source.width, source.height, matrix, true)
      if (upright !== source) source.recycle()
      return upright
    } catch (error: RuntimeException) {
      source.recycle()
      throw error
    }
  }
}
