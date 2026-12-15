package com.lingxi.code.teams

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.lingxi.code.R
import com.lingxi.code.theme.lingxiOutlinedColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * The rows of a cloud live dataset, read page by page with `queryLive`: sort by one column, filter one column for a value, and load more.
 * The columns are the ones the service returns for this reader. [read] sends one `queryLive` query and returns the reply.
 */
@Composable
internal fun TeamLiveRecords(table: LiveTable, onReauthorize: () -> Unit, read: suspend (JSONObject) -> JSONObject) {
    var query by remember(table) { mutableStateOf(LiveQuery()) }
    var filterColumn by remember(table) { mutableStateOf<String?>(null) }
    var filterText by remember(table) { mutableStateOf("") }
    var records by remember(table) { mutableStateOf(LiveRecords()) }
    var loading by remember(table) { mutableStateOf(false) }
    var failure by remember(table) { mutableStateOf<LiveFailure?>(null) }
    var attempt by remember(table) { mutableStateOf(0) }
    val coroutine = rememberCoroutineScope()
    // Every first page starts a new run. A "load more" is not cancelled by a newer sort, filter or retry, and
    // a page or failure of an older run is not part of these rows, even when the query is the same again.
    val runs = remember(table) { intArrayOf(0) }

    suspend fun page(base: LiveRecords, after: JSONArray?, run: Int) {
        if (run != runs[0]) return
        loading = true
        failure = null
        try {
            val reply = read(query.command(table, after))
            if (run != runs[0]) return
            records = base.append(reply, table)
            loading = false
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (error: Exception) {
            if (run != runs[0]) return
            val reason = LiveFailure.of(error)
            records = records.afterFailure(reason)
            if (reason == LiveFailure.Access) ++runs[0]
            failure = reason
            loading = false
        }
    }

    // A new sort, filter or retry starts again from the first page; a newer one cancels the read in flight.
    LaunchedEffect(table, query, attempt) {
        records = LiveRecords()
        page(LiveRecords(), null, ++runs[0])
    }

    if (failure == LiveFailure.Access) {
        Text(stringResource(LiveFailure.Access.message), color = MaterialTheme.colorScheme.error)
        TextButton(onClick = onReauthorize) { Text(stringResource(R.string.common_retry)) }
        return
    }
    val draft = query.copy(filterColumn = filterColumn, filterText = filterText)
    fun applyFilter() { if (draft.valid(table)) query = draft }

    Column {
        Row {
            ColumnMenu(stringResource(R.string.teams_live_sort), query.sort, stringResource(R.string.teams_live_sort_default), table) {
                query = query.copy(sort = it)
            }
            TextButton(onClick = { query = query.copy(descending = !query.descending) }) {
                Text(stringResource(if (query.descending) R.string.teams_live_descending else R.string.teams_live_ascending))
            }
        }
        Row {
            ColumnMenu(stringResource(R.string.teams_live_filter), filterColumn, stringResource(R.string.teams_live_filter_none), table) {
                filterColumn = it
                if (it == null) { filterText = ""; query = query.copy(filterColumn = null, filterText = "") }
            }
            if (filterColumn != null) {
                TextButton(enabled = draft.valid(table), onClick = ::applyFilter) { Text(stringResource(R.string.teams_live_apply)) }
            }
        }
        if (filterColumn != null) {
            OutlinedTextField(value = filterText, onValueChange = { filterText = it }, singleLine = true,
                label = { Text(stringResource(R.string.teams_live_filter_value)) }, colors = lingxiOutlinedColors(),
                isError = !draft.valid(table))
        }
        failure?.let {
            Text(stringResource(it.message), color = MaterialTheme.colorScheme.error)
            TextButton(onClick = { attempt++ }) { Text(stringResource(R.string.common_retry)) }
        }
        records.rows.forEach { row ->
            val description = row.cells.joinToString(", ") { it.column + " " + (it.value ?: "") }
            Column(Modifier.semantics(mergeDescendants = true) { contentDescription = description }) {
                SelectionContainer {
                    Column {
                        row.cells.forEach { cell ->
                            Row {
                                Text(cell.column + "  ", style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                                Text(cell.value ?: "—")
                            }
                        }
                    }
                }
            }
            HorizontalDivider()
        }
        if (loading) CircularProgressIndicator()
        else if (records.rows.isEmpty() && failure == null) Text(stringResource(R.string.teams_live_no_rows), color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (records.hasMore && !loading) {
            TextButton(onClick = { val run = runs[0]; coroutine.launch { page(records, records.after, run) } }) { Text(stringResource(R.string.teams_live_load_more)) }
        }
    }
}

/** A button that names [label] and the current choice, and opens the table's columns, with [none] first. */
@Composable
private fun ColumnMenu(label: String, selected: String?, none: String, table: LiveTable, choose: (String?) -> Unit) {
    var open by remember { mutableStateOf(false) }
    TextButton(onClick = { open = true }) { Text("$label: ${selected ?: none}") }
    DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
        DropdownMenuItem(text = { Text(none) }, onClick = { open = false; choose(null) })
        table.columns.forEach { column ->
            DropdownMenuItem(text = { Text(column.name) }, onClick = { open = false; choose(column.name) })
        }
    }
}
