package com.lingxi.code.cron

import com.lingxi.code.R
import com.lingxi.code.model.EngineModelState
import com.lingxi.code.settings.ProviderAccountsState

/** Keep a missing account directory distinct from a directory with zero eligible models.
 * The host determines eligibility for the project's enabled execution bindings. */
internal fun cronProjectModels(snapshot: ProviderAccountsState): List<String>? {
    if (!snapshot.loaded || snapshot.accounts.isEmpty()) return null
    return snapshot.modelAvailability.asSequence()
        .filter { it.hasEligibleAccounts && it.executionBindingId.isNotBlank() && it.modelId.isNotBlank() }
        .map { "${it.executionBindingId}/${it.modelId}" }
        .distinct()
        .toList()
}

/** Account-backed references can include custom models absent from the built-in
 * directory. Keep qualified ids intact, including slashes in the model name. */
internal fun cronProjectCatalog(catalog: EngineModelState, eligible: List<String>?): EngineModelState {
    val available = eligible ?: catalog.available
    val allowed = available.toHashSet()
    return catalog.copy(
        available = available,
        active = catalog.active.takeIf { it in available }.orEmpty(),
        details = catalog.details.filterKeys { it in allowed },
    )
}

/** Same density thresholds as the desktop editor. Unknown expressions stay editable. */
internal data class CronTimingAdvice(val days: Int, val slower: String?) {
    companion object {
        private val part = Regex("""(\*|[0-9]+(?:-[0-9]+)?)(?:/([0-9]+))?""")
        private fun count(field: String, max: Int): Int? {
            val values = mutableSetOf<Int>()
            for (segment in field.split(',')) {
                val (base, suffix) = part.matchEntire(segment)?.destructured ?: return null
                val stride = if (suffix.isEmpty()) 1 else suffix.toIntOrNull()?.takeIf { it > 0 } ?: return null
                val start = if (base == "*") 0 else base.substringBefore('-').toIntOrNull() ?: return null
                val end = when {
                    '-' in base -> base.substringAfter('-').toIntOrNull() ?: return null
                    base == "*" || suffix.isNotEmpty() -> max
                    else -> start
                }
                if (start !in 0..max || end !in start..max) return null
                values.addAll(start..end step stride)
            }
            return values.size
        }

        fun forSchedule(cron: String, recurring: Boolean): CronTimingAdvice? {
            if (!recurring) return null
            val fields = cron.trim().split(Regex("""\s+"""))
            if (fields.size != 5) return null
            val runs = (count(fields[0], 59) ?: return null) * (count(fields[1], 23) ?: return null)
            return when {
                runs > 96 -> CronTimingAdvice(1, "*/15 " + fields.drop(1).joinToString(" "))
                runs >= 24 -> CronTimingAdvice(7, null)
                else -> null
            }
        }
    }
}

/** These only prefill an editable draft. No schedule exists until Save. */
internal enum class CronTemplate(val title: Int, val instructions: Int, val cron: String) {
    Prices(R.string.cron_prices_title, R.string.cron_prices_description, "0 9 * * *"),
    Concerts(R.string.cron_concerts_title, R.string.cron_concerts_description, "0 9 * * 5"),
    Weekend(R.string.cron_weekend_title, R.string.cron_weekend_description, "0 9 * * 4"),
    Finances(R.string.cron_finances_title, R.string.cron_finances_description, "0 16 * * 5"),
    Meals(R.string.cron_meals_title, R.string.cron_meals_description, "0 10 * * 0"),
    Flights(R.string.cron_flights_title, R.string.cron_flights_description, "0 9 * * *"),
}

internal enum class CronFrequency { Daily, Weekdays, Weekly, Custom }

/** Only project schedules the simple controls can represent exactly. The original
 * expression remains authoritative until the user changes a control. */
internal data class CronEditorSchedule(
    val frequency: CronFrequency = CronFrequency.Custom,
    val hour: Int = 9,
    val minute: Int = 0,
    val weekday: Int = 1,
) {
    val expression: String?
        get() {
            val days = when (frequency) {
                CronFrequency.Daily -> "*"
                CronFrequency.Weekdays -> "1-5"
                CronFrequency.Weekly -> weekday.toString()
                CronFrequency.Custom -> return null
            }
            return "$minute $hour * * $days"
        }

    companion object {
        const val DEFAULT = "0 8 * * 1-5"
        private val simple = Regex("""([0-9]+)\s+([0-9]+)\s+\*\s+\*\s+(\*|1-5|[0-6])""")

        fun parse(cron: String): CronEditorSchedule {
            val (m, h, days) = simple.matchEntire(cron.trim())?.destructured ?: return CronEditorSchedule()
            val minute = m.toIntOrNull()?.takeIf { it in 0..59 } ?: return CronEditorSchedule()
            val hour = h.toIntOrNull()?.takeIf { it in 0..23 } ?: return CronEditorSchedule()
            val frequency = when (days) {
                "*" -> CronFrequency.Daily
                "1-5" -> CronFrequency.Weekdays
                else -> CronFrequency.Weekly
            }
            return CronEditorSchedule(frequency, hour, minute, days.toIntOrNull() ?: 1)
        }
    }
}

internal fun AndroidCronTask.matchesFilter(filter: String, query: String): Boolean {
    val automation = CronAutomation.from(task)
    return (filter == "all" || automation.status == filter) &&
        (query.isBlank() || "${automation.name} ${task.prompt} ${task.cron} ${scope.projectName}"
            .contains(query.trim(), ignoreCase = true))
}

/** Preserve the linked result even when it has fallen outside the recent rows. */
internal fun List<CronRunRecord>.visibleCronHistory(selectedRunId: String?): List<CronRunRecord> {
    val recent = take(50)
    if (selectedRunId == null || recent.any { it.runId == selectedRunId }) return recent
    val linked = firstOrNull { it.runId == selectedRunId } ?: return recent
    return listOf(linked) + recent.take(49)
}
