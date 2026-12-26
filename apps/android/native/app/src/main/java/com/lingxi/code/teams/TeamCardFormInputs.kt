package com.lingxi.code.teams

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import org.json.JSONObject

@Composable
internal fun CardFormInputs(form: CardForm, enabled: Boolean, current: JSONObject?, change: (String, String) -> Unit) {
    form.fields.forEach { field ->
        key(field.id) {
            val label = field.label + " · " + field.id
            val input = form.inputs.getValue(field.id)
            val colors = MaterialTheme.colorScheme
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(label, style = MaterialTheme.typography.labelLarge)
                if (current != null) Text(stringResource(R.string.teams_data_current_value, current.get(field.id).toString()),
                    style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                if (field.type == "boolean") {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf("true" to R.string.common_yes, "false" to R.string.common_no).forEach { (value, title) ->
                            TextButton(onClick = { change(field.id, value) }, enabled = enabled,
                                modifier = Modifier.semantics { selected = input == value }
                                    .testTag("teams.visualization.field." + field.id + "." + value)) {
                                if (input == value) Icon(Icons.Outlined.Check, null)
                                Text(stringResource(title))
                            }
                        }
                    }
                } else {
                    val keyboard = when (field.type) {
                        "number" -> KeyboardType.Decimal
                        "integer" -> KeyboardType.Number
                        else -> KeyboardType.Text
                    }
                    BasicTextField(value = input, onValueChange = { change(field.id, it) }, enabled = enabled,
                        keyboardOptions = KeyboardOptions(keyboardType = keyboard), singleLine = field.type != "string",
                        textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
                        cursorBrush = SolidColor(colors.primary),
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                            .semantics { contentDescription = label }.testTag("teams.visualization.field." + field.id)
                            .background(colors.surfaceContainerHighest, MaterialTheme.shapes.small).padding(12.dp))
                    if (input.isNotEmpty() && field.parse(input) == null) {
                        Text(stringResource(R.string.teams_data_invalid_field), style = MaterialTheme.typography.bodySmall,
                            color = colors.error)
                    }
                }
            }
        }
    }
}
