package com.lingxi.code.teams

import com.lingxi.code.DistributionFeatures
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class TeamDataActionsTest {
    private fun read() = objectOf("schemaVersion" to 4, "access" to "edit", "canInsert" to true,
        "partitions" to JSONArray(listOf("north")), "data" to objectOf("records" to JSONArray()))
    private fun draft() = objectOf("changes" to objectOf("coffee" to 18))
    private fun row(revision: Int) = read().put("data", objectOf("records" to JSONArray().put(
        objectOf("value" to objectOf("coffee" to 15), "partition" to "north",
            "reference" to objectOf("record" to "r", "revision" to revision)))))
    private fun insert(raw: JSONObject = draft()) = CardEdit.parse("insert", "expenses", "edit", raw)

    @Test fun publicReleasesRefuseLocalActionsButKeepBotLinksAndOtherRoutes() {
        val release = DistributionFeatures(false)
        assertFalse(release.datasetManagement || release.localDataSources || release.localApps)
        assertThrows(IllegalStateException::class.java) { release.requireLocalApps() }
        listOf("apps/a1", "market/app", "market/bot").forEach { assertFalse(release.allowsRoute(it)) }
        listOf("market/bot/b1", "project/a1", "remote/host/id", "cron/job/id", "team/chat").forEach {
            assertTrue(release.allowsRoute(it))
        }
        val internal = DistributionFeatures(true)
        assertTrue(internal.localApps && internal.localDataSources && internal.datasetManagement)
        assertTrue(internal.allowsRoute("apps/a1") && internal.allowsRoute("market/app"))
        internal.requireLocalApps()
    }

    @Test fun builderAndItsSkillAreUnavailableEvenFromExistingCatalogs() {
        val release = DistributionFeatures(false)
        listOf("local-app", "LocalApp", "local-app-builder@lingxi", "lingxi-coder/local-app-builder",
            "https://github.com/lingxi-coder/local-app-builder.git").forEach {
            assertFalse(release.allowsExtension(it))
            assertTrue(DistributionFeatures(true).allowsExtension(it))
        }
        assertFalse(release.allowsRoute("extensions/plugin/local-app-builder@lingxi"))
        assertTrue(release.allowsRoute("extensions/skill/visualize"))
        assertTrue(release.allowsExtension("webmcp"))
    }

    private fun formRead(revision: Int? = null): JSONObject {
        val source = read()
        val fields = JSONArray()
        for ((id, type) in mapOf("item" to "string", "amount" to "number", "qty" to "integer", "paid" to "boolean")) {
            fields.put(objectOf("id" to id, "type" to type, "label" to "Label $id"))
        }
        if (revision != null) {
            val value = objectOf("item" to "Coffee", "amount" to 18.5, "qty" to revision, "paid" to false)
            source.put("data", objectOf("records" to JSONArray().put(objectOf("partition" to "default",
                "reference" to objectOf("record" to "r", "revision" to revision), "value" to value))))
        }
        return source.put("partitions", JSONArray(listOf("default"))).put("formFields", fields)
    }

    @Test fun nativeInsertRequiresAllFourTypedInputsAndAnExplicitSave() {
        val form = CardEdit.parse("form", "records", "edit", objectOf("partition" to "default"))
        val empty = form.prepare(formRead())
        assertTrue(empty.form!!.inputs.values.all(String::isEmpty))
        assertFalse(empty.canSave)
        assertThrows(IllegalStateException::class.java) { empty.request() }
        val partial = empty.update("item", "Coffee").update("amount", "18.5").update("qty", "1")
        assertFalse(partial.canSave)
        val filled = partial.update("paid", "false")
        assertTrue(filled.canSave)
        val values = filled.request().getJSONObject("value")
        assertEquals("Coffee", values.getString("item"))
        assertEquals(18.5, values.getDouble("amount"), 0.0)
        assertEquals(1L, values.getLong("qty"))
        assertEquals(false, values.get("paid"))
        val operation = filled.operation
        values.put("amount", 400)
        assertEquals(18.5, filled.request().getJSONObject("value").getDouble("amount"), 0.0)
        assertEquals(operation, filled.operation)
        for ((id, invalid) in listOf("item" to " ", "qty" to "3.2", "qty" to "9007199254740992",
            "amount" to "Infinity", "amount" to "1e999", "paid" to "yes")) {
            assertFalse(filled.update(id, invalid).canSave)
        }
    }

    @Test fun nativeEditSendsOnlyChangesAndRebasesWithoutOverwritingConcurrentFields() {
        val form = CardEdit.parse("form", "records", "edit", objectOf("record" to "r", "expectedRevision" to 1))
        val initial = form.prepare(formRead(1))
        assertEquals("Coffee", initial.form!!.inputs["item"])
        assertEquals("false", initial.form.inputs["paid"])
        assertFalse(initial.canSave)
        assertFalse(initial.update("amount", "18.50").canSave)
        val edited = initial.update("amount", "20")
        assertTrue(edited.canSave)
        assertEquals(setOf("amount"), edited.request().getJSONObject("changes").keys().asSequence().toSet())
        val latest = form.prepare(formRead(2)).rebase(edited)
        assertEquals("2", latest.form!!.inputs["qty"])
        assertEquals("20", latest.form.inputs["amount"])
        assertEquals(2L, latest.request().getLong("expectedRevision"))
        assertEquals(setOf("amount"), latest.request().getJSONObject("changes").keys().asSequence().toSet())
        assertNotEquals(edited.operation, latest.operation)
        assertThrows(TeamMessageFailure::class.java) { form.prepare(formRead(2).put("schemaVersion", 7)).rebase(edited) }
    }

    @Test fun nativeFormRejectsGuestFieldsMissingSchemasReadOnlyAndLocalApps() {
        for (options in listOf(JSONObject(), objectOf("partition" to "north"), objectOf("record" to "r"),
            objectOf("partition" to "default", "changes" to draft()), objectOf("record" to "r", "expectedRevision" to 0))) {
            assertThrows(TeamMessageFailure::class.java) { CardEdit.parse("form", "records", "edit", options) }
        }
        val form = CardEdit.parse("form", "records", "edit", objectOf("partition" to "default"))
        assertThrows(TeamMessageFailure::class.java) { form.prepare(read().put("partitions", JSONObject.NULL)) }
        assertThrows(TeamMessageFailure::class.java) { form.prepare(formRead().put("access", "live")) }
        assertThrows(TeamMessageFailure::class.java) { form.prepare(formRead().put("requiresLocalApp", true), localApps = true) }
        val field = objectOf("label" to "Item", "id" to "item", "type" to "string")
        for (bad in listOf(JSONArray(), JSONArray().put(field).put(field), JSONArray().put(JSONObject()),
            JSONArray().put(objectOf("id" to "__proto__", "type" to "string", "label" to "Item")),
            JSONArray(List(33) { objectOf("label" to "Field", "id" to "f$it", "type" to "integer") }))) {
            assertThrows(TeamMessageFailure::class.java) { form.prepare(formRead().put("formFields", bad)) }
        }
        val editing = CardEdit.parse("form", "records", "edit", objectOf("record" to "r", "expectedRevision" to 1))
        assertThrows(TeamMessageFailure::class.java) { editing.prepare(formRead(1).put("requiresLocalApp", true), localApps = true) }
        val invalid = formRead(1)
        invalid.getJSONObject("data").getJSONArray("records").getJSONObject(0).getJSONObject("value").remove("qty")
        assertThrows(TeamMessageFailure::class.java) { editing.prepare(invalid) }
    }

    @Test fun immutableInsertHasNoRecordAndReusesOperationForRetry() {
        val raw = draft()
        val edit = insert(raw)
        raw.getJSONObject("changes").put("coffee", 500)
        val save = edit.prepare(read())
        val operation = save.operation
        assertEquals("insert", save.action)
        val first = save.request()
        assertEquals(setOf("schemaVersion", "partition", "value"), first.keys().asSequence().toSet())
        assertEquals(18, first.getJSONObject("value").getInt("coffee"))
        assertEquals("north", first.getString("partition"))
        first.getJSONObject("value").put("coffee", 99)
        assertEquals(18, save.request().getJSONObject("value").getInt("coffee"))
        assertEquals(operation, save.operation)
        assertNotEquals(operation, edit.prepare(read()).operation)
        assertEquals("default", edit.prepare(read().put("partitions", JSONObject.NULL)).partition)
    }

    @Test fun untrustedInsertCannotEscalateOrSupplyRecordOrOperation() {
        for (key in listOf("record", "dataset", "operation", "expectedRevision", "schemaVersion", "action")) {
            assertThrows(TeamMessageFailure::class.java) { insert(draft().put(key, "x")) }
        }
        for (mode in listOf("pinned", "live", null)) {
            assertThrows(TeamMessageFailure::class.java) { CardEdit.parse("insert", "a", mode, draft()) }
        }
        assertThrows(TeamMessageFailure::class.java) { insert(draft().put("partition", "south")).prepare(read()) }
        assertThrows(TeamMessageFailure::class.java) { insert().prepare(read().put("partitions", JSONArray())) }
        assertThrows(TeamMessageFailure::class.java) { insert().prepare(read().put("access", "live")) }
        assertThrows(TeamMessageFailure::class.java) { insert().prepare(read().put("requiresLocalApp", true)) }
        assertThrows(TeamMessageFailure::class.java) { insert().prepare(read().also { it.remove("canInsert") }) }
    }

    @Test fun onlyTheOpenedEditableDatasetIsAWritableTarget() {
        val ref = objectOf("kind" to "dataset", "dataset" to "expenses")
        val binding = objectOf("mode" to "edit", "alias" to "records", "reference" to ref)
        val opened = objectOf("bindings" to JSONArray().put(binding))
        assertEquals("expenses", opened.editableDataset("records"))
        assertNull(opened.editableDataset("other"))
        binding.put("mode", "live")
        assertNull(opened.editableDataset("records"))
        binding.put("mode", "edit")
        ref.put("kind", "snapshot")
        assertNull(opened.editableDataset("records"))
        assertNull(JSONObject().editableDataset("records"))
    }

    @Test fun patchesUseFetchedRevisionAndRebaseDoesNotMutateTheDraft() {
        val patch = CardEdit.parse("patch", "a", "edit", draft().put("record", "r").put("expectedRevision", 1))
        val old = patch.prepare(row(1))
        val latest = patch.prepare(row(2))
        assertEquals(1L, patch.expectedRevision)
        assertEquals(1L, old.request().getLong("expectedRevision"))
        assertEquals(2L, latest.request().getLong("expectedRevision"))
        assertEquals(18, latest.request().getJSONObject("changes").getInt("coffee"))
        assertNotEquals(old.operation, latest.operation)
        assertThrows(TeamMessageFailure::class.java) { patch.prepare(row(2).put("access", "live")) }
    }

    @Test fun guestCapabilitiesFailClosedAndNeverLeakOperations() {
        val page = read().put("operation", "secret").visualizationPage() as JSONObject
        assertTrue(page.getBoolean("canInsert"))
        assertFalse(page.has("operation"))
        val managed = read().put("requiresLocalApp", true)
        assertEquals("live", (managed.visualizationPage() as JSONObject).getString("access"))
        assertFalse((managed.visualizationPage(localApps = true) as JSONObject).getBoolean("canInsert"))
        assertEquals("edit", (managed.visualizationPage(localApps = true) as JSONObject).getString("access"))
        assertFalse((read().put("access", "live").visualizationPage() as JSONObject).getBoolean("canInsert"))
        assertFalse((read().also { it.remove("canInsert") }.visualizationPage() as JSONObject).getBoolean("canInsert"))
    }

    @Test fun multiplePartitionsNeedExplicitSelectionEvenWithDefault() {
        for (allowed in listOf(listOf("east", "west"), listOf("default", "west"))) {
            val page = read().put("partitions", JSONArray(allowed))
            assertThrows(TeamMessageFailure::class.java) { insert().prepare(page) }
            assertEquals("west", insert(draft().put("partition", "west")).prepare(page).request().getString("partition"))
        }
    }

    @Test fun pendingDecisionsAreVisibleOnlyInConversationPermissionsAndOnlyWhenCurrent() {
        val proposal = objectOf("id" to "p", "action" to "create", "canDecide" to true,
            "expiresAt" to 30L, "teamOwned" to true)
        val response = objectOf("proposals" to JSONArray().put(proposal)
            .put(JSONObject(proposal.toString()).put("canDecide", false))
            .put(JSONObject(proposal.toString()).put("expiresAt", 5L)))
        assertEquals(listOf(proposal), pendingDataProposals(response, null, 10))
        assertTrue(pendingDataProposals(response, "card", 10).isEmpty())
        assertTrue(pendingDataProposals(response, null, 30).isEmpty())
    }

    @Test fun proposalDecisionIsBoundToImmutableIdAndExpires() {
        val proposal = objectOf("id" to "p", "action" to "create", "canDecide" to true,
            "teamOwned" to true, "expiresAt" to 110, "value" to draft())
        val decision = dataDecision(proposal, true, false, 10)
        assertEquals("live", decision.getString("mode"))
        assertEquals(setOf("id", "action", "decision", "mode"), decision.keys().asSequence().toSet())
        assertEquals("edit", dataDecision(proposal, true, true, 10).getString("mode"))
        assertFalse(dataDecision(proposal, false, true, 10).has("mode"))
        assertEquals("edit", dataDecision(proposal.put("teamOwned", false), true, false, 10).getString("mode"))
        assertFalse(dataDecision(proposal.put("action", "patch"), true, false, 10).has("mode"))
        assertThrows(IllegalArgumentException::class.java) { dataDecision(proposal, true, true, 110) }
        assertThrows(IllegalArgumentException::class.java) { dataDecision(proposal.put("canDecide", false), true, true, 10) }
    }

    @Test fun interruptedGrantAndApprovalCarryTheSameModeAndReceipt() {
        val proposal = objectOf("id" to "p", "action" to "create", "canDecide" to true,
            "teamOwned" to true, "expiresAt" to 110, "saving" to true, "savingMode" to "live")
        assertEquals("live", dataDecision(proposal, true, true, 10).getString("mode"))
        assertThrows(IllegalArgumentException::class.java) { dataDecision(proposal, false, false, 10) }
        assertFalse(proposal.put("savingMode", "bad").canDecideData(10))
        val row = objectOf("dataset" to "d", "title" to "Test", "grant" to "g", "mode" to "edit", "operation" to "old")
        val retry = retryDataAccess(row)!!
        assertEquals("old", retry.getString("operation"))
        assertFalse(retry.has("title"))
        assertNull(retryDataAccess(row.put("mode", "delete")))
    }

    @Test fun renewalRequiresAnExplicitChoiceEvenForThePreviousMode() {
        val token = "A_-" + "0".repeat(40)
        val grant = objectOf("dataset" to "d", "grant" to "g", "canManage" to true, "canChangeMode" to true,
            "mode" to "edit", "renewal" to token)
        assertEquals(token, grant.dataRenewal())
        for (mode in listOf("live", "edit")) {
            val request = dataAccessChange(grant, mode, "op")
            assertEquals(token, request.getString("renewal"))
            assertEquals(mode, request.getString("mode"))
            assertFalse(retryDataAccess(request)!!.has("renewal"))
        }
        assertFalse(dataAccessChange(grant, "revoke", "op").has("renewal"))
        grant.remove("renewal")
        assertFalse(dataAccessChange(grant, "live", "op").has("renewal"))
    }

    @Test fun renewalRejectsMalformedTokensOrMissingManagementRights() {
        val token = "A".repeat(43)
        val grant = objectOf("dataset" to "d", "grant" to "g", "canManage" to true, "canChangeMode" to true)
        for (value in listOf(token.drop(1), token + "A", token.drop(1) + "=", JSONObject.NULL, 1)) {
            grant.put("renewal", value)
            assertNull(grant.dataRenewal())
            assertThrows(IllegalArgumentException::class.java) { dataAccessChange(grant, "edit", "op") }
            assertFalse(dataAccessChange(grant, "revoke", "op").has("renewal"))
        }
        grant.put("renewal", token)
        for (right in listOf("canManage", "canChangeMode")) {
            grant.put(right, false)
            assertNull(grant.dataRenewal())
            assertThrows(IllegalArgumentException::class.java) { dataAccessChange(grant, "live", "op") }
            grant.remove(right)
            assertNull(grant.dataRenewal())
            assertThrows(IllegalArgumentException::class.java) { dataAccessChange(grant, "live", "op") }
            grant.put(right, true)
        }
    }

    @Test fun cardFiltersByOriginalMessageAndChangesOnlyOneGrant() {
        assertEquals("viz_1", dataPermissionQuery("viz_1").getString("messageId"))
        assertFalse(dataPermissionQuery().has("messageId"))
        val grant = objectOf("dataset" to "d", "grant" to "g", "canManage" to true)
        assertEquals("g", dataAccessChange(grant, "revoke", "op").getString("grant"))
        grant.put("canChangeMode", false)
        assertThrows(IllegalArgumentException::class.java) { dataAccessChange(grant, "edit", "op") }
        assertEquals("revoke", dataAccessChange(grant, "revoke", "op").getString("mode"))
        assertThrows(IllegalArgumentException::class.java) { dataAccessChange(grant.put("canManage", false), "edit", "op") }
    }
}
