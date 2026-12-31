package com.lingxi.code.bots

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lingxi.code.R
import com.lingxi.code.project.PersonalBotProfile
import com.lingxi.code.theme.LXRadius
import com.lingxi.code.theme.LocalPalette
import org.json.JSONException
import org.json.JSONObject

/** Only a local interactive session host offers this action. */
internal val LocalBotProposalReview = staticCompositionLocalOf<((PersonalBotDraft) -> Unit)?> { null }

// Android's JSONObject also accepts comments, single quotes and unquoted values.
// Check the flat four-field grammar before decoding, with no recursion into untrusted input.
private val proposalShape = run {
    val space = """[ \t\r\n]*+"""
    val text = """"(?:[^"\\\x00-\x1f]++|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*+""""
    val number = """(?:0|[1-9][0-9]*+)(?:\.[0-9]++)?(?:[eE][+-]?[0-9]++)?"""
    val field = """$space$text$space:$space(?:$text|$number)$space"""
    Regex("""$space\{$field(?:,$field){3}\}$space""")
}

/** Mirrors Desktop parseBotProposal. The assistant supplies text, never grants or model selection. */
internal fun parseBotProposal(source: String): PersonalBotDraft? {
    if (source.length > 100_000 || !proposalShape.matches(source)) return null
    val json = try { JSONObject(source) } catch (_: JSONException) { return null }
    if ((json.opt("schemaVersion") as? Number)?.toDouble() != 1.0) return null
    val name = (json.opt("name") as? String)?.trim() ?: return null
    val description = (json.opt("description") as? String)?.trim() ?: return null
    val persona = json.opt("persona") as? String ?: return null
    val profile = PersonalBotProfile(description = description, persona = persona)
    if (persona.isBlank() || profile.validationError(name) != null) return null
    return PersonalBotDraft(expected = null, name = name, profile = profile)
}

@Composable
internal fun BotProposalCard(draft: PersonalBotDraft, review: (PersonalBotDraft) -> Unit) {
    Column(Modifier.fillMaxWidth().background(LocalPalette.current.fieldFill, LXRadius.card).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(draft.name, style = MaterialTheme.typography.titleMedium)
        Text(draft.profile.description.ifBlank { draft.profile.persona }, maxLines = 4, overflow = TextOverflow.Ellipsis)
        Button(onClick = { review(draft) }, modifier = Modifier.testTag("bots.personal.review")) {
            Text(stringResource(R.string.local_bot_review))
        }
    }
}
