package com.lingxi.code.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.components.ModelDetailsDialog
import com.lingxi.code.components.ModelDetailsInfoButton
import com.lingxi.code.components.ModelSelectionSheet
import com.lingxi.code.model.CatalogModelDetails
import com.lingxi.code.model.GenericProvider
import com.lingxi.code.model.ProviderModelVisibility
import com.lingxi.code.model.ProviderModelVisibilityRules
import com.lingxi.code.theme.LingXiTheme
import com.lingxi.code.theme.lingxiOutlinedColors

// The built-in catalog owns its capabilities. A preset with a custom
// endpoint, however, emits a user profile just like a custom provider.
internal fun GenericProvider.editableImageInputModel(): String? =
    model.trim().takeIf { it.isNotEmpty() && !ProviderSettingsRepository.usesBuiltInProfile(this) }

internal fun GenericProvider.withModelImageInput(enabled: Boolean): GenericProvider {
    val id = editableImageInputModel() ?: return this
    return copy(visionModels = if (enabled) visionModels + id else visionModels - id)
}

/** Preserve catalog order and the first account row for each ID, including host-only models. */
internal class ProviderModelIndex(
    catalogIds: List<String>,
    accountAvailability: List<ProviderAccountModelAvailability>,
) {
    val availabilityById = buildMap<String, ProviderAccountModelAvailability> {
        accountAvailability.forEach { putIfAbsent(it.modelId, it) }
    }
    val projectedModels: List<ProviderAccountModelAvailability>
    val allModelIds: List<String>

    init {
        val ids = catalogIds.toCollection(linkedSetOf())
        projectedModels = availabilityById.values.filter { ids.add(it.modelId) }
        allModelIds = ids.toList()
    }
}

/** One catalog, with separate single-select and visibility-management tasks. */
@Composable
internal fun ProviderModelSheet(
    provider: GenericProvider,
    models: List<CatalogModelDetails>,
    catalogLoaded: Boolean,
    manageVisibility: Boolean,
    onUpdate: (GenericProvider) -> Unit,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
    accountAvailability: List<ProviderAccountModelAvailability> = emptyList(),
) {
    val t = LingXiTheme.palette
    var query by remember { mutableStateOf("") }
    var customExpanded by remember { mutableStateOf(models.isEmpty()) }
    var details by remember { mutableStateOf<CatalogModelDetails?>(null) }
    val catalog = remember(models) { models.distinctBy { it.modelId } }
    val index = remember(catalog, accountAvailability) {
        ProviderModelIndex(catalog.map { it.modelId }, accountAvailability)
    }
    val needle = query.trim()
    val matches = remember(catalog, needle) {
        if (needle.isEmpty()) catalog else catalog.filter {
            it.modelId.contains(needle, ignoreCase = true) || it.displayName.contains(needle, ignoreCase = true)
        }
    }
    val projectedMatches = remember(index, needle) {
        if (needle.isEmpty()) index.projectedModels
        else index.projectedModels.filter { it.modelId.contains(needle, ignoreCase = true) }
    }
    val allModelIds = index.allModelIds
    val selectedIds = remember(allModelIds, provider.showInModelPicker, provider.visibleModelIds) {
        ProviderModelVisibilityRules.selectedCatalogModelIds(
            allModelIds, ProviderModelVisibility(showInModelPicker = provider.showInModelPicker, visibleModelIds = provider.visibleModelIds),
        ).toHashSet()
    }
    ModelSelectionSheet(
        title = stringResource(if (manageVisibility) R.string.settings_provider_visible_models else R.string.settings_provider_default_model),
        onDismiss = onDismiss,
    ) {
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            label = { Text(stringResource(R.string.composer_search_models_placeholder)) },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 8.dp).testTag("provider.models.search"),
            colors = lingxiOutlinedColors(),
        )
        LazyColumn(Modifier.weight(1f).then(if (manageVisibility) Modifier else Modifier.selectableGroup())) {
            if (manageVisibility) {
                item {
                    ListItem(
                        headlineContent = { Text(stringResource(R.string.settings_provider_show_in_picker)) },
                        trailingContent = { Switch(checked = provider.showInModelPicker, onCheckedChange = null) },
                        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                        modifier = Modifier.toggleable(provider.showInModelPicker, role = Role.Switch) {
                            onUpdate(provider.copy(showInModelPicker = it))
                        }.testTag("provider.models.visible"),
                    )
                }
            } else {
                item {
                    TextButton(onClick = { customExpanded = !customExpanded }, modifier = Modifier.padding(horizontal = 12.dp)) {
                        Text(stringResource(R.string.settings_provider_custom_model_id))
                    }
                    if (customExpanded) {
                        Column(Modifier.padding(horizontal = 24.dp, vertical = 8.dp)) {
                            OutlinedTextField(
                                value = provider.model,
                                onValueChange = onSelect,
                                keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(
                                    keyboardType = androidx.compose.ui.text.input.KeyboardType.Ascii,
                                ),
                                label = { Text(stringResource(R.string.settings_provider_model_id)) },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth().testTag("provider.models.custom"),
                                colors = lingxiOutlinedColors(),
                            )
                            Text(stringResource(R.string.settings_provider_custom_model_hint), style = MaterialTheme.typography.bodySmall, color = t.text3)
                        }
                        provider.editableImageInputModel()?.let { modelId ->
                            val enabled = modelId in provider.visionModels
                            ListItem(
                                headlineContent = { Text(stringResource(R.string.settings_model_image_input)) },
                                supportingContent = { Text(stringResource(R.string.settings_model_image_input_hint)) },
                                trailingContent = { Switch(checked = enabled, onCheckedChange = null) },
                                colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                                modifier = Modifier
                                    .toggleable(enabled, role = Role.Switch) { onUpdate(provider.withModelImageInput(it)) }
                                    .testTag("provider.models.image-input"),
                            )
                        }
                    }
                }
            }
            if (allModelIds.isEmpty()) {
                item {
                    Text(
                        stringResource(if (catalogLoaded) R.string.settings_provider_model_catalog_unavailable else R.string.settings_provider_catalog_loading),
                        color = t.text3, modifier = Modifier.padding(24.dp),
                    )
                }
            } else if (matches.isEmpty() && projectedMatches.isEmpty()) {
                item { Text(stringResource(R.string.composer_no_matching_models), color = t.text3, modifier = Modifier.padding(24.dp)) }
            }
            if (!manageVisibility || provider.showInModelPicker) {
                items(matches, key = { it.modelId }) { model ->
                    val selected = if (manageVisibility) model.modelId in selectedIds else model.modelId == provider.model
                    val select = {
                        if (manageVisibility) {
                            val base = provider.visibleModelIds ?: allModelIds
                            onUpdate(provider.copy(visibleModelIds = if (selected) base - model.modelId else (base + model.modelId).distinct()))
                        } else onSelect(model.modelId)
                    }
                    ListItem(
                        headlineContent = { Text(model.displayName) },
                        supportingContent = {
                            val availability = index.availabilityById[model.modelId]
                            Column {
                                if (model.displayName != model.modelId) Text(model.modelId)
                                if (availability != null) Text(accountModelPermissionLabel(availability.permissionStatus))
                                if (availability != null && availability.eligibleAccountIds.isEmpty()) Text(stringResource(R.string.provider_account_model_no_eligible))
                            }
                        },
                        leadingContent = if (manageVisibility) null else { { RadioButton(selected = selected, onClick = null) } },
                        trailingContent = {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                ModelDetailsInfoButton(onClick = { details = model })
                                if (manageVisibility) Switch(checked = selected, onCheckedChange = null)
                            }
                        },
                        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                        modifier = (if (manageVisibility) Modifier.toggleable(selected, role = Role.Switch) { select() }
                            else Modifier.selectable(selected, role = Role.RadioButton, onClick = select))
                            .testTag("provider.models.row.${model.modelId}"),
                    )
                }
            }
            if (!manageVisibility || provider.showInModelPicker) {
                items(projectedMatches, key = { it.modelId }) { model ->
                    val selected = if (manageVisibility) model.modelId in selectedIds else model.modelId == provider.model
                    val select = {
                        if (manageVisibility) {
                            val base = provider.visibleModelIds ?: allModelIds
                            onUpdate(provider.copy(visibleModelIds = if (selected) base - model.modelId else (base + model.modelId).distinct()))
                        } else onSelect(model.modelId)
                    }
                    ListItem(
                        headlineContent = { Text(model.modelId) },
                        supportingContent = { Column {
                            Text(accountModelPermissionLabel(model.permissionStatus))
                            if (model.eligibleAccountIds.isEmpty()) Text(stringResource(R.string.provider_account_model_no_eligible))
                        } },
                        leadingContent = if (manageVisibility) null else { { RadioButton(selected = selected, onClick = null) } },
                        trailingContent = if (manageVisibility) { { Switch(checked = selected, onCheckedChange = null) } } else null,
                        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
                        modifier = (if (manageVisibility) Modifier.toggleable(selected, role = Role.Switch) { select() }
                            else Modifier.selectable(selected, role = Role.RadioButton, onClick = select))
                            .testTag("provider.models.row.${model.modelId}"),
                    )
                }
            }
            if (manageVisibility && provider.showInModelPicker && selectedIds.isEmpty()) {
                item { Text(stringResource(R.string.settings_provider_picker_hidden_empty), color = t.statusTesting, modifier = Modifier.padding(24.dp)) }
            }
        }
    }
    details?.let { ModelDetailsDialog(it, onDismiss = { details = null }) }
}
