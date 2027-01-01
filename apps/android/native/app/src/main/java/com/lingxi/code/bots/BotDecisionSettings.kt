package com.lingxi.code.bots

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.secure.AndroidSecureStorageAdapter
import com.lingxi.code.teams.TeamSummary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

@Composable
internal fun BotDecisionSettings(
    uid: String, team: TeamSummary, bot: String, current: BotDecisionRoute?, enabled: Boolean,
    update: (BotDecisionRoute?) -> Unit,
) {
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    var expanded by remember(uid, team.id, bot) { mutableStateOf(false) }
    var provider by remember { mutableStateOf("openai") }
    var model by remember { mutableStateOf("gpt-6-luna") }
    var secret by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val active = enabled && !busy && uid.isNotBlank()
    Text(stringResource(R.string.bot_service_title), style = MaterialTheme.typography.titleSmall)
    Text(stringResource(R.string.bot_service_hint), style = MaterialTheme.typography.bodySmall)
    fun apply(route: BotDecisionRoute, remove: Boolean) {
        if (!active) return
        val key = secret.trim().toByteArray()
        secret = ""
        failed = false
        busy = true
        scope.launch {
            try {
                val slot = route.account(uid, team.id, team.generation, bot)
                withContext(Dispatchers.IO) {
                    val store = AndroidSecureStorageAdapter(context)
                    if (remove) store.delete(BotDecisionRoute.SERVICE, slot)
                    else store.store(BotDecisionRoute.SERVICE, slot, key)
                }
                update(route.takeUnless { remove })
                expanded = false
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { failed = true }
            finally { key.fill(0); busy = false }
        }
    }
    if (current != null) {
        Text((if (current.provider == "openai") "OpenAI Decisions" else "Jev · TypeSafe") + " · " + current.model)
        TextButton(enabled = active, onClick = { apply(current, true) }) { Text(stringResource(R.string.bot_service_remove)) }
    } else if (!expanded) {
        OutlinedButton(enabled = active, onClick = { expanded = true }) { Text(stringResource(R.string.bot_service_add)) }
    } else {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("openai" to "OpenAI Decisions", "jev" to "Jev · TypeSafe").forEach { (id, name) ->
                FilterChip(provider == id, enabled = active, onClick = {
                    if (provider != id) {
                        secret = ""
                        provider = id
                        model = if (id == "openai") "gpt-6-luna" else "jev-1.16.0"
                    }
                }, label = { Text(name) }, modifier = Modifier.weight(1f))
            }
        }
        OutlinedTextField(model, { model = it }, label = { Text(stringResource(R.string.session_details_model)) },
            singleLine = true, enabled = active, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(secret, { secret = it }, label = { Text("API Key") }, singleLine = true, enabled = active,
            visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
        val reference = remember(provider, model) { BotDecisionRoute(provider, model.trim(), UUID.randomUUID().toString()) }
        Row {
            TextButton(enabled = active, onClick = { secret = ""; expanded = false }) { Text(stringResource(R.string.common_cancel)) }
            Button(onClick = { apply(reference, false) }, enabled = active && reference.valid() &&
                secret.trim().length in 1..4096 && secret.trim().all { it.code in 33..126 }) {
                Text(stringResource(R.string.bot_service_save))
            }
        }
    }
    if (failed) Text(stringResource(R.string.bot_service_error), color = MaterialTheme.colorScheme.error)
}
