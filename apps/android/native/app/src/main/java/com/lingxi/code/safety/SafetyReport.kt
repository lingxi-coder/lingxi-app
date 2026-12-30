package com.lingxi.code.safety

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.google.firebase.auth.FirebaseAuth
import com.lingxi.code.R
import com.lingxi.code.account.AccountTokens
import com.lingxi.code.teams.TeamHttp
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID

internal enum class ReportKind(val wire: String, val label: Int) {
    AI("ai", R.string.safety_report_ai),
    MESSAGE("message", R.string.safety_report_message),
    USER("user", R.string.safety_report_user),
    BOT("bot", R.string.safety_report_bot),
}

private enum class Reason(val wire: String, val label: Int) {
    HARMFUL("harmful", R.string.safety_harmful), ABUSE("abuse", R.string.safety_abuse),
    PRIVACY("privacy", R.string.safety_privacy), OTHER("other", R.string.safety_other),
}

@Composable
internal fun ReportButton(kind: ReportKind, reference: String) {
    var open by remember(kind, reference) { mutableStateOf(false) }
    TextButton(onClick = { open = true }) { Text(stringResource(kind.label)) }
    if (open) ReportDialog(kind, reference) { open = false }
}

/** Only the fields displayed in the form may leave the device. The optional
 * reference is never a transcript, prompt, media URL or account credential. */
@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
internal fun ReportDialog(kind: ReportKind, reference: String, close: () -> Unit) {
    val auth = remember { FirebaseAuth.getInstance() }
    val owner = remember { auth.currentUser?.uid }
    var details by remember { mutableStateOf("") }
    var reason by remember { mutableStateOf(Reason.HARMFUL) }
    var includeReference by remember { mutableStateOf(false) }
    val body = (if (includeReference) "[$reference]\n" else "") + details.trim()
    val id = remember(kind, reason, body) { UUID.randomUUID().toString() }
    var busy by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    AlertDialog(onDismissRequest = { if (!busy) close() }, title = { Text(stringResource(kind.label)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (sent) Text(stringResource(R.string.safety_received, id))
                else {
                    Text(stringResource(if (owner == null) R.string.safety_guest else R.string.safety_signed))
                    FlowRow {
                        Reason.entries.forEach { option ->
                            FilterChip(selected = option == reason, enabled = !busy, onClick = { reason = option },
                                label = { Text(stringResource(option.label)) })
                        }
                    }
                    OutlinedTextField(value = details, enabled = !busy, minLines = 3, maxLines = 8,
                        colors = lingxiOutlinedColors(),
                        onValueChange = { if (it.length <= 2000) details = it },
                        label = { Text(stringResource(R.string.safety_details)) },
                        supportingText = { Text("${body.length}/2000") })
                    if (reference.isNotBlank()) FilterChip(selected = includeReference, enabled = !busy,
                        onClick = { includeReference = !includeReference },
                        label = { Text(stringResource(R.string.safety_include, reference)) })
                    if (failed) Text(stringResource(R.string.safety_error), color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = {
            if (sent) TextButton(onClick = close) { Text(stringResource(android.R.string.ok)) }
            else TextButton(enabled = !busy && details.isNotBlank() && body.length <= 2000, onClick = {
                busy = true
                failed = false
                scope.launch {
                    try {
                        TeamHttp.requireProductionReports()
                        val user = auth.currentUser
                        check(user?.uid == owner)
                        val token = user?.let { checkNotNull(AccountTokens.token(auth, it)).also { value -> check(value.isNotBlank()) } }
                        check(auth.currentUser?.uid == owner)
                        val payload = JSONObject().put("reportId", id).put("kind", kind.wire)
                            .put("reason", reason.wire).put("details", body)
                        if (owner == null) payload.put("anonymous", true)
                        val result = TeamHttp.sendSafetyReport(token, payload)
                        check(result.getBoolean("ok") && result.getString("reportId") == id)
                        sent = true
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        failed = true
                    } finally {
                        busy = false
                    }
                }
            }) { Text(stringResource(R.string.safety_send)) }
        },
        dismissButton = {
            if (!sent) TextButton(enabled = !busy, onClick = close) { Text(stringResource(android.R.string.cancel)) }
        })
}
