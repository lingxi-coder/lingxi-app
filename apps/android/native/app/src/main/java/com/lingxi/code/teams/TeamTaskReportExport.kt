package com.lingxi.code.teams

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun TeamTaskReportExport(model: TeamMessagingModel, team: TeamSummary, viewer: String, online: Boolean, dismiss: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var pending by remember { mutableStateOf<Pair<Long, ByteArray>?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<Int?>(null) }

    fun save(uri: Uri?) {
        val document = pending
        pending = null
        if (uri == null || document == null) { busy = false; return }
        scope.launch {
            try {
                if (!model.canSaveTaskReport(team, viewer, document.first)) throw TeamMessageFailure("STALE_MEMBERSHIP")
                withContext(Dispatchers.IO) {
                    checkNotNull(context.contentResolver.openOutputStream(uri, "wt")).use { it.write(document.second) }
                }
                dismiss()
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: Exception) { error = teamsErrorRes((failure as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE") }
            finally { busy = false }
        }
    }
    val json = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json"), ::save)
    val csv = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/csv"), ::save)
    fun export(asCSV: Boolean) {
        if (busy || !online) return
        busy = true
        error = null
        scope.launch {
            try {
                pending = model.taskReport(team, viewer, asCSV)
                if (asCSV) csv.launch("my-task-summaries.csv") else json.launch("my-task-summaries.json")
            } catch (cancelled: CancellationException) { busy = false; pending = null; throw cancelled }
            catch (failure: Exception) {
                busy = false
                pending = null
                val code = (failure as? TeamMessageFailure)?.code ?: "SERVICE_UNAVAILABLE"
                error = if (code == "TASK_REPORT_CURSOR_LOOP") R.string.teams_report_cursor_loop else teamsErrorRes(code)
            }
        }
    }
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text(stringResource(R.string.teams_report_export)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.teams_report_intro))
                if (busy) Text(stringResource(R.string.teams_report_generating))
                error?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            TextButton(enabled = online && !busy, onClick = { export(false) }) { Text("JSON") }
            TextButton(enabled = online && !busy, onClick = { export(true) }) { Text("CSV") }
        },
        dismissButton = { TextButton(onClick = dismiss) { Text(stringResource(R.string.common_cancel)) } },
    )
}
