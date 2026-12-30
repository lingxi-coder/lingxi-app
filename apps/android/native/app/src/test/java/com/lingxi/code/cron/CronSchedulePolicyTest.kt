package com.lingxi.code.cron

import org.junit.Assert.assertFalse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CronSchedulePolicyTest {
    @Test
    fun templatesUseDesktopTimesAndWeekdays() {
        assertEquals(listOf("0 9 * * *", "0 9 * * 5", "0 9 * * 4", "0 16 * * 5", "0 10 * * 0", "0 9 * * *"),
            CronTemplate.entries.map { it.cron })
        CronTemplate.entries.forEach { assertEquals(it.cron, CronEditorSchedule.parse(it.cron).expression) }
    }

    @Test
    fun editorRoundTripsDesktopSchedulesWithoutChangingCustomExpressions() {
        assertEquals("0 8 * * 1-5", CronEditorSchedule.DEFAULT)
        val weekdays = CronEditorSchedule.parse(CronEditorSchedule.DEFAULT)
        assertEquals(CronFrequency.Weekdays, weekdays.frequency)
        assertEquals("0 8 * * *", weekdays.copy(frequency = CronFrequency.Daily).expression)
        for (day in 0..6) {
            val weekly = CronEditorSchedule.parse("  05  09 * * $day ")
            assertEquals(CronFrequency.Weekly, weekly.frequency)
            assertEquals(day, weekly.weekday)
            assertEquals("5 9 * * $day", weekly.expression)
            assertEquals("59 23 * * $day", weekly.copy(hour = 23, minute = 59).expression)
        }
        listOf("*/15 * * * *", "1 9 15 1 *", "60 0 * * *", "0 24 * * *", "0 8 * * 7", "1 2 3", "+5 9 * * *").forEach {
            assertEquals(CronFrequency.Custom, CronEditorSchedule.parse(it).frequency)
            assertNull(CronEditorSchedule.parse(it).expression)
        }
    }

    @Test
    fun repeatingSchedulesRespectAndroidFifteenMinuteFloor() {
        assertFalse(CronSchedulePolicy.isAndroidSupportedRecurring("* * * * *", recurring = true))
        assertFalse(CronSchedulePolicy.isAndroidSupportedRecurring("*/5 * * * *", recurring = true))
        assertFalse(CronSchedulePolicy.isAndroidSupportedRecurring("0,10 * * * *", recurring = true))
        assertTrue(CronSchedulePolicy.isAndroidSupportedRecurring("*/15 * * * *", recurring = true))
        assertTrue(CronSchedulePolicy.isAndroidSupportedRecurring("0,15,30,45 * * * *", recurring = true))
        assertTrue(CronSchedulePolicy.isAndroidSupportedRecurring("5 * * * *", recurring = true))
    }

    @Test
    fun oneShotIsExemptFromRecurringFloor() {
        assertTrue(CronSchedulePolicy.isAndroidSupportedRecurring("* * * * *", recurring = false))
    }

    @Test
    fun malformedScheduleFailsClosedForRecurringTask() {
        assertFalse(CronSchedulePolicy.isAndroidSupportedRecurring("not cron", recurring = true))
        assertFalse(CronSchedulePolicy.isAndroidSupportedRecurring("61 * * * *", recurring = true))
        assertFalse(CronSchedulePolicy.isAndroidSupportedRecurring("*/0 * * * *", recurring = true))
    }
}
