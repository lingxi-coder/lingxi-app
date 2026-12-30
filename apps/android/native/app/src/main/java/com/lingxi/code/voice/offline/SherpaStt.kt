package com.lingxi.code.voice.offline

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineMoonshineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineRecognizer
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import com.lingxi.code.voice.audio.AudioDriverException
import com.lingxi.code.voice.audio.DeviceAudioError
import com.lingxi.code.voice.audio.DeviceAudioErrorKind
import com.lingxi.code.voice.audio.RealtimeSpeechCallbacks
import com.lingxi.code.voice.audio.RealtimeSpeechSession
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.coroutineContext
import kotlin.math.sqrt

/**
 * On-device speech-to-text via sherpa-onnx (offline pack). Wraps the
 * com.k2fsa.sherpa.onnx API (config shapes mirror ~/lingxi/android's
 * RealSherpaOnnxEngine). One instance per STT model id; built lazily and reused.
 *
 * [transcribeOnce] records one utterance from the mic (16 kHz PCM16) with a
 * simple RMS VAD (stop after trailing silence) and returns the recognized text.
 * Requires RECORD_AUDIO (the orb requests it before calling).
 */
class SherpaStt private constructor(
    private val online: OnlineRecognizer?,
    private val offline: OfflineRecognizer?,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /**
     * Record one utterance and transcribe it. The UI checks RECORD_AUDIO before
     * entering this method; the constructor is still guarded because permission
     * can be revoked between that check and opening the recorder.
     */
    @SuppressLint("MissingPermission")
    suspend fun transcribeOnce(): String? = withContext(Dispatchers.IO) {
        val sampleRate = SpeechCaptureBuffer.SAMPLE_RATE
        val minBuf = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val record = try {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION, sampleRate,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                maxOf(minBuf, sampleRate),
            )
        } catch (denied: SecurityException) {
            throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.PermissionDenied, denied.message ?: "Microphone permission is not granted."))
        } catch (error: Throwable) {
            throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.Unavailable, error.message ?: "Microphone capture is unavailable"))
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.Unavailable, "Offline microphone capture is unavailable"))
        }
        val samples = SpeechCaptureBuffer(streaming = false)
        try {
            record.startRecording()
            val frame = SpeechCaptureBuffer.FRAME
            val buf = ShortArray(frame)
            var ambient = 0f; var calibrated = 0
            var voiced = 0; var silence = 0; var started = false
            var frames = 0
            while (frames < SpeechCaptureBuffer.MAX_FRAMES) {
                coroutineContext.ensureActive()
                val n = record.read(buf, 0, frame)
                if (n == 0) continue
                if (n < 0) throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.NativeFailure, "Offline microphone read failed ($n)"))
                val sum = samples.append(buf, n)
                val rms = sqrt(sum / n).toFloat()
                frames++
                if (calibrated < 10) { ambient += rms; calibrated++; continue } // 1s noise floor
                val thr = maxOf(0.02f, 1.8f * (ambient / 10f))
                if (rms > thr) { voiced++; silence = 0; if (voiced >= 3) started = true }
                else if (started) { silence++; if (silence >= 12) break } // ~1.2s trailing silence ends turn
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: AudioDriverException) {
            throw error
        } catch (denied: SecurityException) {
            throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.PermissionDenied, denied.message ?: "Microphone permission was revoked"))
        } catch (error: Throwable) {
            throw AudioDriverException(DeviceAudioError(DeviceAudioErrorKind.NativeFailure, error.message ?: "Offline speech recognition failed"))
        } finally {
            try { record.stop() } catch (_: Throwable) {}
            record.release()
        }
        coroutineContext.ensureActive()
        if (!samples.hasEnoughAudio) return@withContext null
        decode(samples.utterance(), sampleRate).trim().ifEmpty { null }
    }

    @SuppressLint("MissingPermission")
    fun openRealtimeSession(
        callbacks: RealtimeSpeechCallbacks,
        onFinished: () -> Unit = {},
    ): RealtimeSpeechSession {
        val stopped = AtomicBoolean(false)
        val closed = AtomicBoolean(false)
        val recorderRef = AtomicReference<AudioRecord?>(null)
        fun notifyClosed() {
            if (closed.compareAndSet(false, true)) callbacks.onClosed()
        }
        val job = scope.launch {
            val sampleRate = SpeechCaptureBuffer.SAMPLE_RATE
            val minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            val record = try {
                AudioRecord(
                    MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    maxOf(minBuf, sampleRate),
                )
            } catch (_: SecurityException) {
                callbacks.onError("permission_denied", "Missing microphone permission", false)
                notifyClosed()
                return@launch
            } catch (error: Throwable) {
                callbacks.onError("audio_io_unavailable", error.message ?: "AudioRecord is unavailable", true)
                notifyClosed()
                return@launch
            }
            recorderRef.set(record)
            if (record.state != AudioRecord.STATE_INITIALIZED) {
                recorderRef.compareAndSet(record, null)
                record.release()
                callbacks.onError("audio_io_unavailable", "AudioRecord is unavailable", true)
                notifyClosed()
                return@launch
            }
            callbacks.onReady()
            val frame = SpeechCaptureBuffer.FRAME
            val buf = ShortArray(frame)
            val onlineStream = online?.createStream("")
            val samples = SpeechCaptureBuffer(streaming = onlineStream != null)
            var ambient = 0f
            var calibrated = 0
            var voiced = 0
            var silence = 0
            var started = false
            var frames = 0
            var lastPartial = ""
            try {
                record.startRecording()
                while (frames < SpeechCaptureBuffer.MAX_FRAMES && !stopped.get()) {
                    coroutineContext.ensureActive()
                    val n = record.read(buf, 0, frame)
                    if (n == 0) continue
                    if (n < 0) {
                        throw AudioDriverException(
                            DeviceAudioError(
                                DeviceAudioErrorKind.NativeFailure,
                                "Offline microphone read failed ($n)",
                            ),
                        )
                    }
                    val sum = samples.append(buf, n)
                    onlineStream?.let { stream ->
                        stream.acceptWaveform(samples.frame(n), sampleRate)
                        while (online?.isReady(stream) == true) {
                            online.decode(stream)
                        }
                    }
                    val rms = sqrt(sum / n).toFloat()
                    callbacks.onInputLevel(rms)
                    frames += 1
                    if (calibrated < 10) {
                        ambient += rms
                        calibrated += 1
                        continue
                    }
                    val threshold = maxOf(0.02f, 1.8f * (ambient / 10f))
                    if (rms > threshold) {
                        voiced += 1
                        silence = 0
                        if (voiced >= 3) started = true
                    } else if (started) {
                        silence += 1
                    }
                    if (started) {
                        onlineStream?.let { stream ->
                            val partial = online.getResult(stream).text.trim()
                            if (partial.isNotEmpty() && partial != lastPartial) {
                                lastPartial = partial
                                callbacks.onPartial(partial)
                            }
                        }
                    }
                    if (started && silence >= 12) break
                }
                coroutineContext.ensureActive()
                if (!samples.hasEnoughAudio) {
                    callbacks.onFinal("")
                    return@launch
                }
                val finalText = when {
                    onlineStream != null -> {
                        onlineStream.inputFinished()
                        while (online?.isReady(onlineStream) == true) {
                            online.decode(onlineStream)
                        }
                        online.getResult(onlineStream).text
                    }
                    else -> decode(samples.utterance(), sampleRate)
                }.trim()
                coroutineContext.ensureActive()
                callbacks.onFinal(finalText)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: AudioDriverException) {
                if (!stopped.get()) {
                    callbacks.onError("provider_error", error.error.message, true)
                }
            } catch (_: Throwable) {
                if (!stopped.get()) {
                    callbacks.onError("provider_error", "Offline speech recognition failed", true)
                }
            } finally {
                onlineStream?.release()
                runCatching { record.stop() }
                recorderRef.compareAndSet(record, null)
                record.release()
                notifyClosed()
            }
        }
        job.invokeOnCompletion {
            try {
                recorderRef.getAndSet(null)?.let { record ->
                    runCatching { record.stop() }
                    runCatching { record.release() }
                }
                notifyClosed()
            } finally {
                onFinished()
            }
        }
        return object : RealtimeSpeechSession {
            override fun stop() {
                stopped.set(true)
                recorderRef.get()?.let { runCatching { it.stop() } }
            }

            override fun cancel() {
                stopped.set(true)
                job.cancel()
                recorderRef.get()?.let { runCatching { it.stop() } }
            }

            override fun close() {
                cancel()
            }
        }
    }

    suspend fun transcribePcm(pcm: ByteArray, sampleRate: Int): String? = withContext(Dispatchers.IO) {
        require(pcm.size % 2 == 0 && sampleRate > 0)
        coroutineContext.ensureActive()
        val samples = FloatArray(pcm.size / 2) { index ->
            ((pcm[index * 2].toInt() and 255) or (pcm[index * 2 + 1].toInt() shl 8)).toShort().toFloat() / 32768f
        }
        val text = decode(samples, sampleRate).trim().ifEmpty { null }
        coroutineContext.ensureActive()
        text
    }

    private fun decode(pcm: FloatArray, sampleRate: Int): String {
        online?.let { rec ->
            val s = rec.createStream("")
            try {
                s.acceptWaveform(pcm, sampleRate)
                s.inputFinished()
                while (rec.isReady(s)) rec.decode(s)
                return rec.getResult(s).text
            } finally { s.release() }
        }
        offline?.let { rec ->
            val s = rec.createStream()
            try {
                s.acceptWaveform(pcm, sampleRate)
                rec.decode(s)
                return rec.getResult(s).text
            } finally { s.release() }
        }
        return ""
    }

    fun close() { scope.cancel(); online?.release(); offline?.release() }

    companion object {
        /** Build the recognizer for an STT [entry] whose files are unpacked in [modelDir]. */
        fun load(entry: GeneratedOfflineModelEntry, modelDir: File): SherpaStt = when (val p = entry.runtimeParams) {
            is GeneratedSherpaRuntimeParams.Asr.OnlineTransducer -> {
                val cfg = OnlineRecognizerConfig().apply {
                    featConfig = FeatureConfig().apply { sampleRate = entry.sampleRateHz; featureDim = 80 }
                    modelConfig = OnlineModelConfig().apply {
                        transducer = OnlineTransducerModelConfig().apply {
                            encoder = File(modelDir, "encoder-epoch-99-avg-1.int8.onnx").absolutePath
                            decoder = File(modelDir, "decoder-epoch-99-avg-1.onnx").absolutePath
                            joiner = File(modelDir, "joiner-epoch-99-avg-1.int8.onnx").absolutePath
                        }
                        tokens = File(modelDir, "tokens.txt").absolutePath
                        numThreads = p.numThreads
                        provider = "cpu"
                    }
                    enableEndpoint = false
                    decodingMethod = p.decoding
                }
                SherpaStt(online = OnlineRecognizer(assetManager = null, config = cfg), offline = null)
            }
            is GeneratedSherpaRuntimeParams.Asr.OfflineMoonshine -> {
                val cfg = OfflineRecognizerConfig().apply {
                    featConfig = FeatureConfig().apply { sampleRate = entry.sampleRateHz; featureDim = 80 }
                    modelConfig = OfflineModelConfig().apply {
                        moonshine = OfflineMoonshineModelConfig().apply {
                            preprocessor = File(modelDir, "preprocess.onnx").absolutePath
                            encoder = File(modelDir, "encode.int8.onnx").absolutePath
                            uncachedDecoder = File(modelDir, "uncached_decode.int8.onnx").absolutePath
                            cachedDecoder = File(modelDir, "cached_decode.int8.onnx").absolutePath
                        }
                        tokens = File(modelDir, "tokens.txt").absolutePath
                        numThreads = p.numThreads
                        provider = "cpu"
                    }
                }
                SherpaStt(online = null, offline = OfflineRecognizer(assetManager = null, config = cfg))
            }
            else -> error("SherpaStt.load: ${entry.id} is not an STT model")
        }
    }
}
