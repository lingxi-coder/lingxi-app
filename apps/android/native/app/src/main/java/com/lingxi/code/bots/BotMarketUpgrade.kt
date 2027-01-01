package com.lingxi.code.bots

import com.lingxi.code.project.PersonalBotMarketSource
import com.lingxi.code.project.PersonalBotProfile

/** The original mobile format doesn't store a base persona. Never infer whether
 * a different local role was customized. Only unchanged skill bytes retain consent. */
internal class BotMarketUpgrade(
    private val current: PersonalBotProfile,
    private val incoming: PersonalBotProfile,
    val capabilities: List<String>,
) {
    val old = requireNotNull(current.market)
    val next = requireNotNull(incoming.market)
    val localRole = current.persona
    val chooseRole = localRole != incoming.persona
    private val previousSkills = old.skills.associateBy { it.name.lowercase() }
    private val nextSkills = next.skills.associateBy { it.name.lowercase() }
    private val previousResources = old.resources.associateBy { it.id }
    private val nextResources = next.resources.associateBy { it.id }
    val added = next.skills.filter { it.name.lowercase() !in previousSkills }.map { it.command }
    val changed = next.skills.filter { skill ->
        previousSkills[skill.name.lowercase()]?.let { it != skill } == true
    }.map { it.command }
    val removed = old.skills.filter { it.name.lowercase() !in nextSkills }.map { it.command }
    val addedResources = next.resources.filter { it.id !in previousResources }.map { it.id }
    val required = next.resources.filter { it.required && previousResources[it.id]?.required == false }.map { it.id }
    val removedResources = old.resources.filter { it.id !in nextResources }.map { it.id }
    val retainedGrants = next.resources.filter { previousResources[it.id]?.text != null }.map { it.id }
    val needsAccessReview = capabilities.isNotEmpty() || addedResources.isNotEmpty() ||
        required.isNotEmpty() || retainedGrants.isNotEmpty()

    init {
        require(old.listingId == next.listingId && old.versionId != next.versionId &&
            old.releaseDigest != next.releaseDigest && next.resources.none { it.text != null })
    }

    fun ready(useReleaseRole: Boolean?, access: Boolean) =
        (!chooseRole || useReleaseRole != null) && (!needsAccessReview || access)

    fun merge(useReleaseRole: Boolean?, access: Boolean): PersonalBotProfile {
        require(ready(useReleaseRole, access))
        val retained = next.skills.filter { previousSkills[it.name.lowercase()] == it }.mapTo(mutableSetOf()) { it.command }
        val allowed = current.skillNames?.filter { !it.startsWith("market:") || it in retained }
            ?: if (next.skills.isEmpty()) null else emptyList()
        return current.copy(
            persona = if (useReleaseRole == true) incoming.persona else current.persona,
            skillNames = allowed,
            market = next.copy(resources = next.resources.map { it.copy(text = previousResources[it.id]?.text) }),
        )
    }
}
