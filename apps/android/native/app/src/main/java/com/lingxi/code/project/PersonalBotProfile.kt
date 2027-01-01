package com.lingxi.code.project

enum class PersonalBotProblem {
    NameRequired, InvalidName, InvalidDescription, InvalidPersona, InvalidMemory, InvalidModel, InvalidPermissionMode, InvalidSkills, InvalidResources,
}

class PersonalBotConflictException : IllegalStateException("The Bot changed while it was being edited")

internal const val MAX_PERSONAL_BOT_SKILLS = 128

internal fun validPersonalBotSkill(name: String): Boolean =
    name.length in 1..256 && name.none { it.code < 32 || it.code == 127 || it.isWhitespace() || it == '\u0085' } &&
        name.toByteArray(Charsets.UTF_8).toString(Charsets.UTF_8) == name

/** Literal prompt text, never a directory, executable or tool grant. */
data class BotPrivateSkill(val name: String, val text: String, val bundle: String? = null) {
    val command: String get() = "private:$name"
    fun valid() = (bundle == null || bundle.matches(Regex("[0-9a-f]{64}"))) && namePattern.matches(name) && ".." !in name &&
        text.length <= 128 * 1024 && text.trimStart('\uFEFF').isNotBlank() &&
        text.none { it < ' ' && it !in "\n\r\t" } &&
        text.toByteArray().let { it.size <= 128 * 1024 && it.toString(Charsets.UTF_8) == text }

    companion object {
        private val namePattern = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
        fun validCatalog(skills: List<BotPrivateSkill>) = skills.size <= 64 &&
            skills.map { it.name.lowercase() }.distinct().size == skills.size &&
            skills.all { it.valid() } && skills.sumOf { it.text.toByteArray().size } <= 256 * 1024
    }
}

/** The project ID and name double as the Bot ID and name. Never persist provider credentials here. */
data class PersonalBotProfile(
    val description: String = "",
    val persona: String = "",
    val memory: String = "",
    val model: String = "",
    val permissionMode: String = "default",
    val revision: Long = 1,
    /** Null follows Code. An explicitly empty list suppresses all model-invoked skills. */
    val skillNames: List<String>? = null,
    val market: PersonalBotMarketSource? = null,
    val privateSkills: List<BotPrivateSkill> = emptyList(),
    /** null accepts reviewed requests from any local Bot. Empty accepts none. */
    val delegationSources: List<String>? = null,
    val voice: BotVoice? = null,
    val botAccess: BotAccess? = null,
) {
    fun permitsDelegation(sourceId: String) = delegationSources?.contains(sourceId) != false

    fun changePrivateSkill(original: BotPrivateSkill?, updated: BotPrivateSkill?): PersonalBotProfile {
        require(original != null || updated != null)
        require(original == null || original in privateSkills)
        if (original == updated) return this
        val next = privateSkills.filterNot { it == original } + listOfNotNull(updated)
        require(BotPrivateSkill.validCatalog(next))
        return copy(privateSkills = next, skillNames = skillNames?.filterNot {
            it == original?.command || it == updated?.command
        })
    }

    // Desktop measures names, descriptions and model references in UTF-16, and files in UTF-8.
    fun validationError(name: String): PersonalBotProblem? {
        val title = name.trim()
        val reference = model.trim()
        return when {
            title.isEmpty() -> PersonalBotProblem.NameRequired
            title.length > 80 || title.hasControl() -> PersonalBotProblem.InvalidName
            description.trim().length > 500 || '\u0000' in description -> PersonalBotProblem.InvalidDescription
            !persona.validContent(64 * 1024) -> PersonalBotProblem.InvalidPersona
            !memory.validContent(128 * 1024) -> PersonalBotProblem.InvalidMemory
            reference.length > 256 || reference.hasControl() -> PersonalBotProblem.InvalidModel
            permissionMode != "default" && permissionMode != "auto" && permissionMode != "acceptEdits" ->
                PersonalBotProblem.InvalidPermissionMode
            voice?.valid() == false || !BotPrivateSkill.validCatalog(privateSkills) ||
                skillNames?.any { key -> key.startsWith("private:") && privateSkills.none { it.command == key } } == true ||
                delegationSources?.let { it.size > 128 || it.toSet().size != it.size || !it.all(::isLowercaseUuid) } == true ->
                PersonalBotProblem.InvalidSkills
            market?.skills?.isNotEmpty() == true && skillNames == null -> PersonalBotProblem.InvalidSkills
            skillNames?.any { name -> name.startsWith("market:") && market?.skills?.none { it.command == name } != false } == true ->
                PersonalBotProblem.InvalidSkills
            skillNames != null && (skillNames.any { !validPersonalBotSkill(it) } ||
                skillNames.toSet().size > MAX_PERSONAL_BOT_SKILLS) -> PersonalBotProblem.InvalidSkills
            botAccess?.valid() == false || market?.validGrants() == false -> PersonalBotProblem.InvalidResources
            else -> null
        }
    }

    internal fun normalized(name: String, nextRevision: Long): PersonalBotProfile {
        require(nextRevision > 0 && validationError(name) == null) { "Invalid personal Bot" }
        return copy(description = description.trim(), model = model.trim(), revision = nextRevision,
            skillNames = skillNames?.distinct())
    }

    private fun String.hasControl() = any { it.code < 32 || it.code == 127 }
    private fun String.validContent(limit: Int) =
        length <= limit && '\u0000' !in this && toByteArray(Charsets.UTF_8).size <= limit
}
