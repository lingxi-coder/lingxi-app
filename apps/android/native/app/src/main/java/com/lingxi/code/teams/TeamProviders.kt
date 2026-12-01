package com.lingxi.code.teams

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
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
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

private data class ProviderRemoval(val provider: DatasetProvider, val operation: String = UUID.randomUUID().toString())

internal fun DatasetProviderKind.label(): Int? = when (this) {
    DatasetProviderKind.Files -> R.string.teams_providers_kind_files
    DatasetProviderKind.Objects -> R.string.teams_providers_kind_objects
    DatasetProviderKind.Postgres, DatasetProviderKind.Mysql, DatasetProviderKind.Sqlite,
    DatasetProviderKind.Mongodb, DatasetProviderKind.Redis -> null
}

/** The product name of a database kind, which is not translated. */
internal fun DatasetProviderKind.brand(): String = when (this) {
    DatasetProviderKind.Postgres -> "PostgreSQL"
    DatasetProviderKind.Mysql -> "MySQL"
    DatasetProviderKind.Sqlite -> "SQLite"
    DatasetProviderKind.Mongodb -> "MongoDB"
    DatasetProviderKind.Redis -> "Redis"
    DatasetProviderKind.Files, DatasetProviderKind.Objects -> ""
}

/**
 * The account's data providers: where its datasets read from. A phone lists them and removes one; adding a provider or replacing its
 * credential is done on Web or Desktop. Only the owner's own providers are ever listed.
 */
@Composable
internal fun TeamProvidersDialog(conversation: String, model: TeamMessagingModel, close: () -> Unit) {
    var providers by remember { mutableStateOf<List<DatasetProvider>?>(null) }
    var failure by remember { mutableStateOf<LiveFailure?>(null) }
    var confirming by remember { mutableStateOf<ProviderRemoval?>(null) }
    var removing by remember { mutableStateOf(false) }
    var attempt by remember { mutableStateOf(0) }
    val coroutine = rememberCoroutineScope()

    suspend fun send(command: JSONObject, operation: String? = null): JSONObject =
        model.dataset(conversation, JSONObject().put("protocol", DatasetResourceRef.PROTOCOL_VERSION).put("dataset", "")
            .put("command", command).apply { if (operation != null) put("operation", operation) })

    LaunchedEffect(attempt) {
        failure = null
        try {
            providers = DatasetProvider.parseList(send(JSONObject().put("action", "listProviders")))
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (error: Exception) {
            failure = LiveFailure.of(error)
        }
    }

    fun remove(removal: ProviderRemoval) {
        if (removing) return
        removing = true
        failure = null
        confirming = null
        coroutine.launch {
            try {
                send(JSONObject().put("action", "removeProvider").put("provider", removal.provider.id), removal.operation)
                providers = providers?.filterNot { it.id == removal.provider.id }
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                failure = LiveFailure.of(error)
            } finally { removing = false }
        }
    }

    val pending = confirming
    if (pending != null) {
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text(stringResource(R.string.teams_providers_remove_title_fmt, pending.provider.name)) },
            text = { Text(stringResource(R.string.teams_providers_remove_message)) },
            confirmButton = { TextButton(onClick = { remove(pending) }) { Text(stringResource(R.string.teams_list_remove)) } },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text(stringResource(R.string.common_cancel)) } },
        )
    }

    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.teams_providers_title)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                failure?.let { Text(stringResource(it.message), color = MaterialTheme.colorScheme.error) }
                val list = providers
                if (list == null) {
                    if (failure == null) CircularProgressIndicator()
                    else TextButton(onClick = { attempt++ }) { Text(stringResource(R.string.common_retry)) }
                } else {
                    if (list.isEmpty()) Text(stringResource(R.string.teams_providers_none), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    list.forEach { provider ->
                        Column {
                            Text(provider.name)
                            val kind = provider.kind.label()?.let { stringResource(it) } ?: provider.kind.brand()
                            val plane = when (provider.plane) {
                                DatasetProviderPlane.Cloud -> stringResource(R.string.teams_providers_plane_cloud)
                                DatasetProviderPlane.Desktop -> stringResource(R.string.teams_providers_plane_device_fmt, provider.device.orEmpty())
                            }
                            val off = if (provider.enabled) "" else " · " + stringResource(R.string.teams_providers_disabled)
                            Text("$kind · $plane$off", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            if (provider.plane == DatasetProviderPlane.Cloud) provider.hint?.let {
                                Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            TextButton(enabled = !removing, onClick = { confirming = ProviderRemoval(provider) }) {
                                Text(stringResource(R.string.teams_list_remove))
                            }
                        }
                    }
                    Text(stringResource(R.string.teams_providers_manage_elsewhere), style = MaterialTheme.typography.bodySmall)
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.common_close)) } },
    )
}
