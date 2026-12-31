package com.lingxi.code.project

enum class PersonalBotProblem {
    NameRequired, InvalidName, InvalidDescription, InvalidPersona, InvalidMemory, InvalidModel, InvalidPermissionMode, InvalidSkills, InvalidResources,
}

class PersonalBotConflictException : IllegalStateException("The Bot changed while it was being edited")

internal const val MAX_PERSONAL_BOT_SKILLS = 128

internal fun validPersonalBotSkill(name: String): Boolean =
    name.length in 1..256 && name.none { it.code < 32 || it.code == 127 || it.isWhitespace() || it == '\u0085' } &&
        name.toByteArray(Charsets.UTF_8).toString(Charsets.UTF_8) == name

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
) {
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
            market?.skills?.isNotEmpty() == true && skillNames == null -> PersonalBotProblem.InvalidSkills
            skillNames?.any { name -> name.startsWith("market:") && market?.skills?.none { it.command == name } != false } == true ->
                PersonalBotProblem.InvalidSkills
            skillNames != null && (skillNames.any { !validPersonalBotSkill(it) } ||
                skillNames.toSet().size > MAX_PERSONAL_BOT_SKILLS) -> PersonalBotProblem.InvalidSkills
            market?.validGrants() == false -> PersonalBotProblem.InvalidResources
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
