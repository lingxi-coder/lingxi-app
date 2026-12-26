package com.lingxi.code.teams

import android.Manifest
import android.content.pm.PackageManager
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.BarChart
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material.icons.outlined.PlayCircleOutline
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import androidx.core.content.ContextCompat
import com.lingxi.code.components.LXIconName
import com.lingxi.code.components.materialIcon
import com.lingxi.code.R
import com.lingxi.code.theme.ConfirmDialog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.ensureActive
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.OutputStream
import java.nio.ByteBuffer
import java.util.UUID

// Files in a Team message (M3-4): choosing them, the unsent files above the message box, and the files of a message in the stream.
// The rules are in `TeamAttachments`; the uploads belong to `TeamsWorkspace`.

/** Prepares chosen files off the main thread and stages large media inputs in the app cache. */
internal object TeamFileReader {
    /** A picture that has to be made into a JPEG is read up to this size; a larger one is refused as too large. */
    private const val PICTURE_BYTES = 64 * 1024 * 1024

    suspend fun read(context: Context, uris: List<Uri>, photos: Boolean, videos: Boolean, draft: List<Int>): List<TeamChosenFile> =
        withContext(Dispatchers.IO) {
            val prepared = TeamAttachments.Preparation(draft)
            for (uri in uris) {
                ensureActive()
                prepared.add(read(context, context.contentResolver, uri, photos, videos, prepared.full))
            }
            prepared.files
        }

    private suspend fun read(context: Context, resolver: ContentResolver, uri: Uri, photo: Boolean, video: Boolean, full: Boolean): TeamChosenFile {
        var name = uri.lastPathSegment ?: "file"; var size = -1L
        runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
                if (row.moveToFirst()) { row.getString(0)?.let { name = it }; if (!row.isNull(1)) size = row.getLong(1) }
            }
        }
        // A provider that does not know a file's kind says "octet-stream": the name decides then.
        var type = ""
        fun refused(code: String, actualSize: Long? = size.takeIf { it >= 0 }) = TeamChosenFile(name, type, ByteArray(0), code, actualSize)
        return try {
            if (full) return refused("ATTACHMENT_COUNT")
            type = resolver.getType(uri).orEmpty().let { if (it == "application/octet-stream") "" else it }
            val picture = photo || type.startsWith("image/")
            val movie = video || type.startsWith("video/") || name.substringAfterLast('.').lowercase() in setOf("mp4", "mov")
            val limit = if (picture && !movie) PICTURE_BYTES else TeamAttachments.FILE_BYTES
            if (size > limit) return refused("ATTACHMENT_TOO_LARGE")

            if (!picture && !movie) {
                val output = ByteArrayOutputStream()
                val copied = copySource(resolver, uri, output, limit) ?: return refused("ATTACHMENT_UNREADABLE")
                if (copied > limit) return refused("ATTACHMENT_TOO_LARGE", copied)
                return TeamChosenFile(name, type, output.toByteArray())
            }

            val suffix = when {
                !movie -> ".img"
                name.endsWith(".mov", ignoreCase = true) -> ".mov"
                else -> ".mp4"
            }
            val source = File.createTempFile("team-import-", suffix, context.cacheDir)
            try {
                val copied = source.outputStream().use { copySource(resolver, uri, it, limit) } ?: return refused("ATTACHMENT_UNREADABLE")
                if (copied > limit) return refused("ATTACHMENT_TOO_LARGE", copied)
                if (movie) return normalizeTeamVideo(context, name, source)

                // A PNG or JPEG within the attachment limit keeps its original bytes.
                if (copied <= TeamAttachments.FILE_BYTES) {
                    val prefix = ByteArray(minOf(copied, 8).toInt())
                    DataInputStream(source.inputStream()).use { it.readFully(prefix) }
                    val kind = TeamAttachments.pictureType(prefix)
                    if (kind != null) return TeamChosenFile(name, kind, source.readBytes())
                }
                val jpeg = TeamPictures.jpeg(source, 4096) ?: return refused("ATTACHMENT_TYPE")
                TeamChosenFile(name.substringBeforeLast('.') + ".jpg", "image/jpeg", jpeg)
            } finally { source.delete() }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { refused("ATTACHMENT_UNREADABLE") }
    }

    private suspend fun copySource(resolver: ContentResolver, uri: Uri, output: OutputStream, limit: Int): Long? =
        resolver.openInputStream(uri)?.use { input ->
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                coroutineContext.ensureActive()
                val count = input.read(buffer)
                if (count < 0) break
                total += count
                if (total > limit) break
                output.write(buffer, 0, count)
            }
            total
        }
}

/** Picture work with `ImageDecoder`, which applies the photo's orientation and never holds a whole large photo decoded. */
internal object TeamPictures {
    /** The picture no larger than [side] pixels a side, upright; null when the bytes are not a picture this device reads. */
    fun small(bytes: ByteArray, side: Int): Bitmap? = small(ImageDecoder.createSource(ByteBuffer.wrap(bytes)), side)

    private fun small(source: ImageDecoder.Source, side: Int): Bitmap? = try {
        ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            val largest = maxOf(info.size.width, info.size.height)
            if (largest > side) { val scale = side.toDouble() / largest; decoder.setTargetSize(maxOf(1, (info.size.width * scale).toInt()), maxOf(1, (info.size.height * scale).toInt())) }
        }
    } catch (_: Exception) { null }

    fun jpeg(file: File, side: Int): ByteArray? {
        val bitmap = small(ImageDecoder.createSource(file), side) ?: return null
        return try { ByteArrayOutputStream().also { if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 85, it)) return null }.toByteArray() } finally { bitmap.recycle() }
    }
}

internal data class TeamThumbnailKey(val attachmentId: String, val sha256: String)

/** Reuses decoded previews within one conversation. Composed rows keep their own reference. */
internal class TeamThumbnailCache<T : Any>(private val byteLimit: Int = 16 * 1024 * 1024) {
    private data class Entry<T>(val picture: T, val bytes: Int)

    val budget = TeamPreviewBudget()
    private val entries = LinkedHashMap<TeamThumbnailKey, Entry<T>>()
    private var usedBytes = 0

    fun peek(key: TeamThumbnailKey): T? = entries[key]?.picture

    fun reuse(key: TeamThumbnailKey): T? {
        val known = entries.remove(key) ?: return null
        entries[key] = known
        return known.picture
    }

    fun store(key: TeamThumbnailKey, picture: T, bytes: Int) {
        if (bytes <= 0 || bytes > byteLimit) return
        usedBytes -= entries.remove(key)?.bytes ?: 0
        val oldest = entries.values.iterator()
        while (usedBytes > byteLimit - bytes) {
            usedBytes -= oldest.next().bytes
            oldest.remove()
        }
        entries[key] = Entry(picture, bytes)
        usedBytes += bytes
    }
}

private fun fileIcon(mime: String): ImageVector = when (mime) {
    "image/png", "image/jpeg" -> Icons.Outlined.Image
    "application/pdf" -> Icons.Outlined.PictureAsPdf
    "video/mp4" -> Icons.Outlined.PlayCircleOutline
    "audio/wav" -> LXIconName.AudioWave.materialIcon
    else -> Icons.AutoMirrored.Outlined.InsertDriveFile
}

// --- the unsent files above the message box ---------------------------------------------------------

/** The message attachment menu opens the system photo or document picker. */
@Composable
internal fun TeamAttachButton(
    enabled: Boolean,
    onChosen: ((List<TeamChosenFile>) -> Unit)?,
    canAttach: Boolean,
    draftSizes: List<Int>,
    onPreparing: (Boolean) -> Unit,
    onMention: (() -> Unit)?,
    onFormat: (TeamTextStyle) -> Unit,
    allowMedia: Boolean = false,
    onDictate: (() -> Unit)? = null,
    onAddData: (() -> Unit)? = null,
    onAddVisualization: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var reading by remember { mutableStateOf(false) }
    var expanded by remember { mutableStateOf(false) }
    var showFormats by remember { mutableStateOf(false) }
    var camera by remember { mutableStateOf(false) }
    var cameraDenied by remember { mutableStateOf(false) }
    val cameraPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) camera = true
        else cameraDenied = true
    }
    if (camera && allowMedia) TeamVideoCamera(onDismiss = { camera = false }) { onChosen?.invoke(listOf(it)) }
    if (cameraDenied) Text(stringResource(R.string.teams_media_camera_denied), style = MaterialTheme.typography.labelSmall)

    fun read(uris: List<Uri>, photos: Boolean = false, videos: Boolean = false) {
        if (uris.isEmpty() || reading || onChosen == null) return
        reading = true
        onPreparing(true)
        scope.launch {
            try { onChosen(TeamFileReader.read(context.applicationContext, uris, photos, videos, draftSizes)) }
            finally {
                reading = false
                onPreparing(false)
            }
        }
    }

    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(TeamAttachments.MESSAGE_FILES)) { uris ->
        read(uris, photos = true)
    }
    val videos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(TeamAttachments.MESSAGE_FILES)) { read(it, videos = true) }
    val documents = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        read(uris)
    }
    val label = stringResource(R.string.teams_composer_add)
    Box {
        IconButton(enabled = enabled && !reading, onClick = { showFormats = false; expanded = true }, modifier = Modifier.testTag(TeamsTags.ATTACH)) {
            if (reading) {
                CircularProgressIndicator(Modifier.size(20.dp).semantics { contentDescription = label }, strokeWidth = 2.dp)
            } else {
                Icon(Icons.Outlined.Add, label)
            }
        }
        DropdownMenu(expanded = expanded && enabled && !reading, onDismissRequest = { expanded = false }) {
            if (showFormats) {
                DropdownMenuItem(text = { Text(stringResource(R.string.remote_back)) }, onClick = { showFormats = false })
                for (style in TeamTextStyle.entries) {
                    val labelId = when (style) {
                        TeamTextStyle.Bold -> R.string.teams_format_bold
                        TeamTextStyle.Italic -> R.string.teams_format_italic
                        TeamTextStyle.Underline -> R.string.teams_format_underline
                        TeamTextStyle.Strike -> R.string.teams_format_strike
                    }
                    DropdownMenuItem(text = { Text(stringResource(labelId)) }, onClick = {
                        expanded = false
                        onFormat(style)
                    })
                }
            } else {
                if (onChosen != null) {
                    DropdownMenuItem(
                        enabled = canAttach,
                        text = { Text(stringResource(R.string.teams_file_add_photos)) },
                        leadingIcon = { Icon(Icons.Outlined.Image, contentDescription = null) },
                        onClick = {
                            expanded = false
                            photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                        },
                    )
                    if (allowMedia) {
                        DropdownMenuItem(enabled = canAttach, text = { Text(stringResource(R.string.teams_media_add_video)) },
                            leadingIcon = { Icon(Icons.Outlined.PlayCircleOutline, null) }, onClick = {
                                expanded = false
                                videos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.VideoOnly))
                            })
                        if (context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
                            DropdownMenuItem(enabled = canAttach, text = { Text(stringResource(R.string.teams_media_shoot)) },
                                leadingIcon = { Icon(Icons.Outlined.Videocam, null) }, onClick = {
                                    expanded = false; cameraDenied = false
                                    val needed = arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO)
                                        .filter { ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED }.toTypedArray()
                                    if (needed.isEmpty()) camera = true else cameraPermission.launch(needed)
                                })
                        }
                    }
                    DropdownMenuItem(
                        enabled = canAttach,
                        text = { Text(stringResource(R.string.teams_file_add_documents)) },
                        leadingIcon = { Icon(Icons.AutoMirrored.Outlined.InsertDriveFile, contentDescription = null) },
                        onClick = {
                            expanded = false
                            documents.launch(if (allowMedia) TeamAttachments.CHOOSER_TYPES + arrayOf("video/mp4", "video/quicktime", "audio/wav", "audio/x-wav") else TeamAttachments.CHOOSER_TYPES)
                        },
                    )
                }
                if (onDictate != null) DropdownMenuItem(text = { Text(stringResource(R.string.composer_record)) },
                    leadingIcon = { Icon(LXIconName.Mic.materialIcon, null) }, onClick = { expanded = false; onDictate() })
                if (onMention != null) {
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.teams_composer_mention)) },
                        leadingIcon = { Text("@") },
                        modifier = Modifier.testTag(TeamsTags.ASK_BOT),
                        onClick = { expanded = false; onMention() },
                    )
                }
                if (onAddData != null) DropdownMenuItem(
                    text = { Text(stringResource(R.string.teams_dataset_title)) },
                    leadingIcon = { Icon(Icons.Outlined.Dns, null) },
                    onClick = { expanded = false; onAddData() },
                )
                if (onAddVisualization != null) DropdownMenuItem(
                    text = { Text(stringResource(R.string.teams_visualization_add)) },
                    leadingIcon = { Icon(Icons.Outlined.BarChart, null) },
                    onClick = { expanded = false; onAddVisualization() },
                )
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.teams_composer_format)) },
                    leadingIcon = { Text("Aa") },
                    onClick = { showFormats = true },
                )
            }
        }
    }
}

/**
 * The files of the unsent message, each with where its upload stands and a button to take it out, and under them the chosen files
 * that were not taken, each with the reason.
 */
@Composable
internal fun TeamDraftFiles(files: List<TeamDraftFile>, refusals: List<TeamFileRefusal>, onRemove: (String) -> Unit,
                            onRetry: (String) -> Unit, onDismissRefusals: () -> Unit) {
    if (files.isEmpty() && refusals.isEmpty()) return
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp).testTag(TeamsTags.DRAFT_FILES), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        files.forEach { file ->
            val remove = stringResource(R.string.teams_file_remove_fmt, file.name)
            Row(
                Modifier.fillMaxWidth().clip(MaterialTheme.shapes.small).background(MaterialTheme.colorScheme.surfaceVariant).padding(start = 10.dp).testTag("teams.composer.file.${file.uploadId}"),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(fileIcon(file.mime), null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Column(Modifier.weight(1f).padding(vertical = 6.dp).semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(file.name, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    when (file.state) {
                        TeamDraftFile.State.Uploading -> {
                            val uploading = stringResource(R.string.teams_file_uploading)
                            LinearProgressIndicator(progress = { file.sent.toFloat() / maxOf(1, file.byteLength) }, modifier = Modifier.fillMaxWidth().semantics { contentDescription = uploading })
                        }
                        TeamDraftFile.State.Ready -> Text(TeamAttachments.size(file.byteLength), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        TeamDraftFile.State.Failed -> Text(stringResource(teamsErrorRes(file.error ?: "UPLOAD_FAILED")), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
                    }
                }
                if (file.retryable) TextButton(onClick = { onRetry(file.uploadId) }) { Text(stringResource(R.string.common_retry)) }
                IconButton(onClick = { onRemove(file.uploadId) }) { Icon(Icons.Outlined.Close, remove, Modifier.size(18.dp)) }
            }
            file.voicePreview?.let { TeamDraftVoicePlayback(it) }
        }
        if (refusals.isNotEmpty()) Row(Modifier.fillMaxWidth().testTag(TeamsTags.REFUSED_FILES), verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f).padding(vertical = 6.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                refusals.forEach { refusal ->
                    val limit = when (refusal.code) {
                        "ATTACHMENT_TOO_LARGE" -> TeamAttachments.FILE_BYTES
                        "ATTACHMENT_TOTAL" -> TeamAttachments.MESSAGE_BYTES
                        else -> null
                    }
                    val size = refusal.byteLength
                    val details = if (size == null || limit == null) "" else " (${TeamAttachments.size(size)} / ${TeamAttachments.size(limit)})"
                    Text("${refusal.name}: ${stringResource(teamsErrorRes(refusal.code))}$details", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                }
            }
            IconButton(onClick = onDismissRefusals) { Icon(Icons.Outlined.Close, stringResource(R.string.common_close), Modifier.size(18.dp)) }
        }
    }
}

// --- the files of a message ---------------------------------------------------------------------------

/**
 * The files a message carries. A picture is shown in the stream; any file opens in another app, from where it can be saved. The
 * bytes are asked of the service each time a file is opened, so someone who can no longer read the conversation cannot open them
 * here. The sender can take a file back; everyone then sees that it was taken back.
 *
 * [pictures] reuses a bounded set of previews while the conversation is open.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun TeamMessageFiles(message: TeamMessage, own: Boolean, workspace: TeamsWorkspace, pictures: TeamThumbnailCache<ImageBitmap>) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var opening by remember(message.id) { mutableStateOf<String?>(null) }
    var failures by remember(message.id) { mutableStateOf<Map<String, String>>(emptyMap()) }
    var takingBack by remember(message.id) { mutableStateOf<TeamMessageAttachment?>(null) }
    val model = workspace.messagingModel
    val conversation = model.state.value.selected
    val takeBack = stringResource(R.string.teams_file_take_back)

    fun open(file: TeamMessageAttachment) {
        if (opening != null) return
        opening = file.attachmentId; failures = failures - file.attachmentId
        scope.launch {
            try {
                val bytes = model.download(file)
                val uri = withContext(Dispatchers.IO) {
                    // One file is out at a time: whatever was opened before is deleted first.
                    workspace.openedFiles.deleteRecursively()
                    val target = File(File(workspace.openedFiles, UUID.randomUUID().toString()).apply { mkdirs() }, TeamAttachments.name(file.name))
                    target.writeBytes(bytes)
                    FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", target)
                }
                context.startActivity(Intent.createChooser(Intent(Intent.ACTION_VIEW).setDataAndType(uri, file.mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), file.name))
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) { failures = failures + (file.attachmentId to ((error as? TeamMessageFailure)?.code ?: "ATTACHMENT_UNREADABLE")) }
            finally { opening = null }
        }
    }

    Column(Modifier.padding(top = 2.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        message.files.forEach { file ->
            if (file.revoked) {
                Row(Modifier.padding(horizontal = 10.dp, vertical = 6.dp).semantics(mergeDescendants = true) {}.testTag("teams.message.file.${file.attachmentId}.revoked"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(Icons.AutoMirrored.Outlined.InsertDriveFile, null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.outline)
                    Column {
                        Text(file.name, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                        Text(stringResource(R.string.teams_file_taken_back), style = MaterialTheme.typography.labelSmall, fontStyle = FontStyle.Italic, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                return@forEach
            }
            if (file.isMedia) {
                androidx.compose.runtime.key(file.attachmentId, file.sha256) {
                    val voiceId = message.id.takeIf { file.mime == "audio/wav" && message.voiceReply?.state == "ready" }
                    TeamReceivedMedia(file, model, failures[file.attachmentId], if (own) ({ takingBack = file }) else null, voiceId)
                }
                return@forEach
            }
            var menu by remember(file.attachmentId) { mutableStateOf(false) }
            val openLabel = stringResource(R.string.teams_file_open_fmt, file.name)
            Box {
                Column(
                    Modifier
                        .combinedClickable(enabled = opening == null, onClickLabel = openLabel, onClick = { open(file) }, onLongClick = if (own) ({ menu = true }) else null)
                        // The description replaces the name and the size, so the size is said as the state.
                        .semantics { contentDescription = openLabel; stateDescription = TeamAttachments.size(file.byteLength); if (own) customActions = listOf(CustomAccessibilityAction(takeBack) { takingBack = file; true }) }
                        .testTag("teams.message.file.${file.attachmentId}"),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (file.isImage) InlinePicture(file, model, pictures, conversation)
                    Row(
                        // At least 48 dp high at every font scale (U6).
                        Modifier.heightIn(min = 48.dp).clip(MaterialTheme.shapes.small).background(MaterialTheme.colorScheme.surfaceVariant).padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (opening == file.attachmentId) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        else Icon(fileIcon(file.mime), null, Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        Column {
                            Text(file.name, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                            Text(TeamAttachments.size(file.byteLength), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text(stringResource(R.string.common_open)) }, onClick = { menu = false; open(file) })
                    DropdownMenuItem(text = { Text(takeBack, color = MaterialTheme.colorScheme.error) }, onClick = { menu = false; takingBack = file })
                }
            }
            failures[file.attachmentId]?.let { code -> Text(stringResource(teamsErrorRes(code)), Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error) }
        }
    }
    takingBack?.let { file ->
        ConfirmDialog(
            title = stringResource(R.string.teams_file_take_back_confirm_fmt, file.name), body = stringResource(R.string.teams_file_take_back_detail),
            confirm = takeBack, destructive = true, onDismiss = { takingBack = null },
            onConfirm = {
                takingBack = null
                failures = failures - file.attachmentId
                scope.launch {
                    try { model.revokeAttachment(file.attachmentId, conversation) }
                    catch (error: CancellationException) { throw error }
                    catch (error: Exception) { failures = failures + (file.attachmentId to ((error as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE")) }
                }
            },
        )
    }
}

/** A picture of a message in the stream, small. It is read through the service when the message comes into view. */
@Composable
private fun InlinePicture(file: TeamMessageAttachment, model: TeamMessagingModel, pictures: TeamThumbnailCache<ImageBitmap>, conversation: String) {
    val key = TeamThumbnailKey(file.attachmentId, file.sha256)
    var picture by remember(pictures, key) { mutableStateOf(pictures.peek(key)) }
    var failed by remember(pictures, key) { mutableStateOf(false) }
    LaunchedEffect(model, pictures, key, conversation) {
        pictures.reuse(key)?.let { picture = it }
        if (picture != null) return@LaunchedEffect
        try {
            val selection = model.previewSelection(conversation)
            pictures.budget.withPreview(file.byteLength) {
                model.checkPreviewSelection(selection)
                pictures.reuse(key)?.let {
                    picture = it
                    return@withPreview
                }
                val bytes = model.download(file, selection)
                val small = withContext(Dispatchers.Default) { TeamPictures.small(bytes, 720) }
                model.checkPreviewSelection(selection)
                if (small == null) failed = true
                else {
                    val decoded = small.asImageBitmap()
                    pictures.store(key, decoded, small.allocationByteCount)
                    picture = decoded
                }
            }
        } catch (error: CancellationException) { throw error }
        catch (_: Exception) { failed = true }
    }
    val visible = picture
    if (visible != null) Image(visible, null, Modifier.widthIn(max = 240.dp).heightIn(max = 240.dp).clip(MaterialTheme.shapes.medium))
    else Box(Modifier.size(160.dp, 110.dp).clip(MaterialTheme.shapes.medium).background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
        if (failed) Icon(Icons.Outlined.Image, null, tint = MaterialTheme.colorScheme.outline) else CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TeamReceivedMedia(file: TeamMessageAttachment, model: TeamMessagingModel, revokeError: String?, revoke: (() -> Unit)?, voiceId: String?) {
    var request by remember { androidx.compose.runtime.mutableIntStateOf(0) }
    val context = LocalContext.current
    var loaded by remember { mutableStateOf<File?>(null) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    val video = file.mime == "video/mp4"
    val title = if (voiceId != null) stringResource(R.string.teams_bot_voice_reply) else file.name
    val label = stringResource(R.string.teams_file_open_fmt, title)
    if (voiceId != null) {
        val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
        DisposableEffect(lifecycle) {
            val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
                if (event == androidx.lifecycle.Lifecycle.Event.ON_STOP) { loaded = null; request = 0 }
            }
            lifecycle.addObserver(observer)
            onDispose { lifecycle.removeObserver(observer) }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val target = loaded
        if (target != null) TeamMediaPlayback(target, video, if (voiceId == null) null else suspend {
            try {
                model.authorizeVoicePlayback(file, voiceId)
                true
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: Exception) {
                failed = (failure as? TeamMessageFailure)?.code ?: "ATTACHMENT_UNREADABLE"
                loaded = null; request = 0
                false
            }
        })
        else Row(
            Modifier.widthIn(max = 320.dp).then(if (video) Modifier.fillMaxWidth().aspectRatio(16f / 9f).heightIn(max = 180.dp) else Modifier.heightIn(min = 48.dp))
                .clip(MaterialTheme.shapes.medium).background(MaterialTheme.colorScheme.surfaceVariant)
                .combinedClickable(enabled = !busy, onClickLabel = label, onClick = { request++ },
                    onLongClick = if (revoke != null) ({ menu = true }) else null)
                .padding(8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally), verticalAlignment = Alignment.CenterVertically,
        ) {
            if (busy) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            else Icon(fileIcon(file.mime), null, Modifier.size(22.dp))
            Text(title, style = MaterialTheme.typography.labelLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(TeamAttachments.size(file.byteLength), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (revoke != null && target != null) TextButton(onClick = revoke) { Text(stringResource(R.string.teams_file_take_back)) }
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text(stringResource(R.string.teams_file_take_back)) }, onClick = { menu = false; revoke?.invoke() })
        }
        (revokeError ?: failed)?.let { Text(stringResource(teamsErrorRes(it)), Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error) }
    }
    LaunchedEffect(request) {
        if (request == 0) return@LaunchedEffect
        val target = teamPlaybackFile(context, video)
        busy = true; failed = null
        try {
            withContext(Dispatchers.IO) { target.writeBytes(model.download(file)) }
            loaded = target
            busy = false
            awaitCancellation()
        }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (error: Exception) { failed = (error as? TeamMessageFailure)?.code ?: "ATTACHMENT_UNREADABLE" }
        finally {
            busy = false
            withContext(Dispatchers.IO + NonCancellable) { target.delete() }
        }
    }
}
