package com.lingxi.code.teams

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R
import java.math.BigDecimal
import java.math.BigInteger
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import com.lingxi.code.theme.lingxiOutlinedColors

@Composable
internal fun TeamDatasetButton(reference: DatasetResourceRef, grant: String, conversation: String, model: TeamMessagingModel) {
    var open by remember(reference, grant, conversation) { mutableStateOf(false) }
    TextButton(onClick = { open = true }) {
        Text(stringResource(if (reference is DatasetResourceRef.Dataset) R.string.teams_dataset_open_live else R.string.teams_dataset_open_fixed))
    }
    if (open) TeamDatasetDialog(reference, grant, conversation, model) { open = false }
}

private data class DatasetRead(val dataset: String, val command: JSONObject)
// A listed record's reference identifies its immutable historical revision. The
// current value is projected through the active schema from describe; a write
// must use that schema version without changing the historical reference.
internal data class TeamDatasetWriteTarget(val reference: DatasetResourceRef.Record, val activeSchemaVersion: Long, val partition: String) {
    init {
        if (activeSchemaVersion !in 1..9_007_199_254_740_991L || reference.schemaVersion > activeSchemaVersion) {
            throw TeamMessageFailure("DATA_CONFLICT")
        }
    }

    fun command(value: JSONObject): JSONObject = JSONObject().put("action", "put").put("record", reference.record)
        .put("partition", partition).put("expectedRevision", reference.revision)
        .put("schemaVersion", activeSchemaVersion).put("value", value)

    companion object {
        fun activeVersion(value: Any?): Long {
            val valid = (value as? Number)?.let { runCatching { BigDecimal(it.toString()).longValueExact() }.getOrNull() }
                ?.takeIf { it in 1..9_007_199_254_740_991L }
            return valid ?: throw TeamMessageFailure("INVALID_DATA")
        }
    }
}

private data class EditableDatasetRow(val target: TeamDatasetWriteTarget, val value: String) {
    val reference get() = target.reference
}
/** The provider of a live dataset, as `describe` names it, and how its rows are read. */
private data class LiveProvider(val name: String?, val online: Boolean?, val access: LiveAccess)
private sealed interface LiveAccess {
    /** The service reads the table: `queryLive`. */
    data class Cloud(val table: LiveTable) : LiveAccess
    /** The owner's Mac reads the table, which a phone cannot ask. */
    data object Desktop : LiveAccess
}
private data class DatasetPage(val title: String, val text: String, val next: Any?, val editable: List<EditableDatasetRow> = emptyList(), val live: LiveProvider? = null)
private data class DatasetEdit(val row: EditableDatasetRow, val value: String = row.value, val operation: String = UUID.randomUUID().toString())

private fun readRequest(reference: DatasetResourceRef, next: Any?): DatasetRead = when (reference) {
    is DatasetResourceRef.Dataset -> DatasetRead(reference.dataset, JSONObject().put("action", "list").apply {
        if (next is String) put("after", next)
    })
    is DatasetResourceRef.Record -> DatasetRead(reference.dataset, JSONObject().put("action", "read").put("reference",
        JSONObject().put("kind", "record").put("dataset", reference.dataset).put("record", reference.record)
            .put("revision", reference.revision).put("schemaVersion", reference.schemaVersion)))
    is DatasetResourceRef.Snapshot -> DatasetRead(reference.dataset, JSONObject().put("action", "openSnapshot")
        .put("snapshot", reference.snapshot).put("block", next as? Int ?: 0))
    is DatasetResourceRef.ReportRelease -> DatasetRead(reference.dataset, JSONObject().put("action", "openReport")
        .put("release", reference.release).apply { if (next is String) put("after", next) })
    is DatasetResourceRef.PageVersion, is DatasetResourceRef.Provider -> throw TeamMessageFailure("INVALID_DATA")
}

private fun rows(values: JSONArray, display: (JSONObject) -> String): String =
    (0 until values.length()).joinToString("\n\n") { display(values.getJSONObject(it)) }

private fun readPage(reference: DatasetResourceRef, dataset: String, result: JSONObject, activeEditSchema: Long?): DatasetPage {
    if (reference is DatasetResourceRef.ReportRelease) {
        val metric = result.getJSONObject("metric")
        val scale = if (metric.getString("kind") == "sum") metric.getInt("scale") else 0
        if (scale !in 0..12) throw TeamMessageFailure("INVALID_DATA")
        val text = rows(result.getJSONArray("groups")) {
            it.getString("group") + "  " + BigDecimal(BigInteger(it.getString("units")), scale).toPlainString()
        }
        return DatasetPage(result.getString("title"), text, result.opt("cursor") as? String)
    }
    if (reference is DatasetResourceRef.Record) {
        if (DatasetResourceRef.parse(result.getJSONObject("reference")) != reference) throw TeamMessageFailure("INVALID_DATA")
        return DatasetPage(reference.record, result.getJSONObject("value").toString(2), null)
    }
    val records = result.getJSONArray("records")
    val changes = mutableListOf<EditableDatasetRow>()
    val text = rows(records) {
        val key = it.getJSONObject("reference").getString("record")
        val value = it.getJSONObject("value").toString(2)
        if (activeEditSchema != null && !it.optBoolean("archived")) {
            val record = DatasetResourceRef.parse(it.getJSONObject("reference")) as? DatasetResourceRef.Record
                ?: throw TeamMessageFailure("INVALID_DATA")
            if (record.dataset != dataset) throw TeamMessageFailure("INVALID_DATA")
            changes.add(EditableDatasetRow(TeamDatasetWriteTarget(record, activeEditSchema, it.getString("partition")), value))
        }
        key + "\n" + value
    }
    val next = if (reference is DatasetResourceRef.Snapshot) (result.opt("nextBlock") as? Number)?.toInt()
    else result.opt("cursor") as? String
    return DatasetPage(dataset, text, next, changes)
}

@Composable
private fun TeamDatasetDialog(reference: DatasetResourceRef, grant: String, conversation: String, model: TeamMessagingModel, close: () -> Unit) {
    var page by remember { mutableStateOf<DatasetPage?>(null) }
    var next by remember { mutableStateOf<Any?>(null) }
    var attempt by remember { mutableStateOf(0) }
    var problem by remember { mutableStateOf<Int?>(null) }
    var saving by remember { mutableStateOf(false) }
    var edit by remember { mutableStateOf<DatasetEdit?>(null) }
    val coroutine = rememberCoroutineScope()
    // Only a dataset reference can be a live dataset.
    val liveDataset = (reference as? DatasetResourceRef.Dataset)?.dataset.orEmpty()

    fun request(dataset: String, command: JSONObject, operation: String? = null): JSONObject =
        JSONObject().put("protocol", DatasetResourceRef.PROTOCOL_VERSION)
            .put("dataset", dataset).put("via", grant).put("command", command).apply {
                if (operation != null) put("operation", operation)
            }

    LaunchedEffect(reference, grant, conversation, attempt) {
        page = null
        problem = null
        edit = null
        try {
            val read = readRequest(reference, next)
            val description = if (reference is DatasetResourceRef.Dataset) model.dataset(conversation, request(read.dataset, JSONObject().put("action", "describe"))) else null
            if (description?.optString("mode") == "live") {
                val provider = description.optJSONObject("provider")
                val access = when (DatasetProviderPlane.parse(provider?.opt("plane"))) {
                    DatasetProviderPlane.Cloud -> LiveAccess.Cloud(LiveTable.parse(description, read.dataset))
                    DatasetProviderPlane.Desktop -> LiveAccess.Desktop
                }
                page = DatasetPage(description.optJSONObject("schema")?.optString("title")?.takeIf { it.isNotEmpty() } ?: read.dataset, "", null,
                    live = LiveProvider(provider?.optString("name")?.takeIf { it.isNotEmpty() }, provider?.takeIf { it.has("online") }?.optBoolean("online"), access))
                return@LaunchedEffect
            }
            val activeEditSchema = description?.takeIf { it.optString("access") == "edit" }
                ?.let { TeamDatasetWriteTarget.activeVersion(it.opt("schemaVersion")) }
            page = readPage(reference, read.dataset, model.dataset(conversation, request(read.dataset, read.command)), activeEditSchema)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (failure: Exception) {
            problem = if (LiveFailure.of(failure) == LiveFailure.Access) R.string.teams_live_access else R.string.teams_data_unavailable
        }
    }

    fun save(change: DatasetEdit) {
        if (saving) return
        val value = runCatching { JSONObject(change.value) }.getOrElse {
            problem = R.string.teams_data_unavailable
            return
        }
        val row = change.row.reference
        val put = change.row.target.command(value)
        saving = true
        problem = null
        coroutine.launch {
            try {
                model.dataset(conversation, request(row.dataset, put, change.operation))
                attempt++
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (failure: Exception) {
                val lostAccess = LiveFailure.of(failure) == LiveFailure.Access
                problem = when {
                    lostAccess -> R.string.teams_live_access
                    (failure as? TeamMessageFailure)?.code == "DATA_CONFLICT" -> R.string.teams_data_conflict
                    else -> R.string.teams_data_unavailable
                }
                if (lostAccess) {
                    page = null
                    edit = null
                }
            } finally { saving = false }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!saving) close() },
        title = { Text(page?.title ?: stringResource(R.string.teams_dataset_view_title)) },
        text = {
            val current = page
            val live = current?.live
            val cloud = live?.access as? LiveAccess.Cloud
            if (live != null && cloud != null && edit == null) {
                TeamLiveRecords(cloud.table, onReauthorize = { page = null; next = null; attempt++ }, header = {
                    problem?.let { Text(stringResource(it)) }
                    live.name?.let { Text(stringResource(R.string.teams_dataset_provider_fmt, it)) }
                }) { query ->
                    model.dataset(conversation, request(liveDataset, JSONObject().put("action", "queryLive").put("query", query)))
                }
            } else Column(Modifier.verticalScroll(rememberScrollState())) {
                problem?.let { Text(stringResource(it)) }
                val change = edit
                if (change != null) {
                    OutlinedTextField(value = change.value, enabled = !saving,
                        onValueChange = { edit = change.copy(value = it, operation = UUID.randomUUID().toString()) },
                        label = { Text(change.row.reference.record) },
                        colors = lingxiOutlinedColors())
                } else if (live != null) {
                    live.name?.let { Text(stringResource(R.string.teams_dataset_provider_fmt, it)) }
                    live.online?.let {
                        Text(stringResource(if (it) R.string.teams_dataset_provider_online else R.string.teams_dataset_provider_offline),
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Text(stringResource(R.string.teams_dataset_open_on_desktop))
                } else if (current != null) {
                    SelectionContainer { Text(if (current.text.isEmpty()) stringResource(R.string.teams_dataset_no_rows) else current.text) }
                    current.editable.forEach { row ->
                        TextButton(onClick = { edit = DatasetEdit(row); problem = null }) {
                            Text(stringResource(R.string.teams_dataset_edit_record) + " " + row.reference.record)
                        }
                    }
                } else if (problem == null) {
                    CircularProgressIndicator()
                }
            }
        },
        dismissButton = {
            val following = page?.next
            if (edit != null) {
                TextButton(enabled = !saving, onClick = { if (problem == R.string.teams_data_conflict) attempt++ else { edit = null; problem = null } }) {
                    Text(stringResource(if (problem == R.string.teams_data_conflict) R.string.common_retry else R.string.common_cancel))
                }
            } else if (following != null) TextButton(onClick = { next = following; attempt++ }) { Text(stringResource(R.string.teams_dataset_next)) }
            else if (problem != null || (page != null && page?.live == null && reference is DatasetResourceRef.Dataset)) {
                TextButton(onClick = { attempt++ }) { Text(stringResource(R.string.common_retry)) }
            }
        },
        confirmButton = {
            val change = edit
            if (change == null) TextButton(onClick = close) { Text(stringResource(R.string.common_close)) }
            else TextButton(enabled = !saving && problem != R.string.teams_data_conflict, onClick = { save(change) }) {
                Text(stringResource(R.string.teams_dataset_save_record))
            }
        },
    )
}
