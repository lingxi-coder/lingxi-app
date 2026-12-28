package com.lingxi.code.computeruse

import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.mockito.Mockito.anyInt
import org.mockito.Mockito.mock
import org.mockito.Mockito.times
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`

class ComputerUseSurfaceTest {
    private val target = ComputerUseWindowTarget("org.example.notes", 4)

    private fun node(text: String, children: Int = 0): AccessibilityNodeInfo =
        mock(AccessibilityNodeInfo::class.java).also {
            `when`(it.windowId).thenReturn(target.windowId)
            `when`(it.packageName).thenReturn(target.packageName)
            `when`(it.text).thenReturn(text)
            `when`(it.childCount).thenReturn(children)
        }

    @Test fun escapedUtf8AndCommasAreChargedIncludingTheLastBooleanByte() {
        val item = JSONObject().put("text", "中文 🎨\n\t\"\\").toString()
        val nodes = listOf(item, item)
        val reference = ComputerUseTree(target, 1, 2)
        nodes.forEach { assertTrue(reference.append(it)) }
        val full = reference.encode(nodes)
        assertFalse(JSONObject(full).getBoolean("truncated"))
        val bytes = full.toByteArray().size

        val exact = ComputerUseTree(target, 1, 2, bytes)
        nodes.forEach { assertTrue(exact.append(it)) }
        assertEquals(full, exact.encode(nodes))

        val oneShort = ComputerUseTree(target, 1, 2, bytes - 1)
        nodes.forEach { assertTrue(oneShort.append(it)) }
        val truncated = oneShort.encode(nodes)
        assertTrue(JSONObject(truncated).getBoolean("truncated"))
        assertEquals(bytes - 1, truncated.toByteArray().size)

        val twoShort = ComputerUseTree(target, 1, 2, bytes - 2)
        assertTrue(twoShort.append(item))
        assertFalse(twoShort.append(item))
        assertFalse(twoShort.append("{}")) // Keep a prefix, never skip a node to fill space.
        val result = JSONObject(twoShort.encode(listOf(item)))
        assertTrue(result.getBoolean("truncated"))
        assertEquals(1, result.getJSONArray("nodes").length())
    }

    @Test fun node501RemainsMatchableEvenThoughTheTreeIsTruncated() {
        val root = node("root", 500)
        val ordinary = node("ordinary")
        val last = node("still visible")
        `when`(root.getChild(anyInt())).thenReturn(ordinary)
        `when`(root.getChild(499)).thenReturn(last)
        val query = JSONObject().put("text", "Visible").put("enabled", JSONObject.NULL)
        val wait = ComputerUseNodeWait(target, query) { true }
        val tree = ComputerUseTree(target, 1, 2)
        var accepted = 0
        val result = scanComputerUseSurface(root) { node, depth, path ->
            if (tree.visit(node.belongsTo(target))) accepted++
            if (node === last) {
                assertEquals(1, depth)
                assertEquals(499, path[0])
            }
            wait.observe(node)
        }
        assertEquals(ComputerUseSurfaceScan.Safe, result)
        assertEquals(500, accepted)
        assertTrue(JSONObject(tree.encode(emptyList())).getBoolean("truncated"))
        assertTrue(wait.satisfied(appears = true))
        assertFalse(wait.satisfied(appears = false))
    }

    @Test fun disappearanceRequiresCompleteObservationAndIgnoresTheOutputByteLimit() {
        val query = JSONObject().put("resource_id", "favorite")
        val absent = ComputerUseNodeWait(target, query) { true }
        assertTrue(absent.observe(node("no match")))
        assertTrue(absent.satisfied(appears = false))
        val foreign = node("foreign")
        `when`(foreign.windowId).thenReturn(42)
        assertFalse(absent.observe(foreign))
        assertFalse(absent.satisfied(appears = false))

        val tree = ComputerUseTree(target, 1, 2)
        val large = node("中".repeat(180_000))
        `when`(large.viewIdResourceName).thenReturn("org.example.notes:id/favorite")
        assertFalse(tree.append(JSONObject().putMatchFields(large).toString()))
        val found = ComputerUseNodeWait(target, query) { true }
        found.observe(large)
        assertFalse(found.satisfied(appears = false))
    }

    @Test fun prunedOutputAndNullChildrenDoNotHideSensitiveSiblings() {
        val root = node("root", 2)
        val last = node("a".repeat(9000) + "确认付款")
        `when`(root.getChild(1)).thenReturn(last)
        var visits = 0
        val result = scanComputerUseSurface(root) { _, _, _ -> visits++; false }
        assertEquals(1, visits)
        assertEquals(ComputerUseSurfaceScan.Sensitive, result)
        verify(last).recycle()
    }

    @Test fun missingChildrenAndOversizedTextFailClosedWithoutReadingTheWholeList() {
        val root = node("root", 100_000)
        assertEquals(ComputerUseSurfaceScan.Incomplete, scanComputerUseSurface(root, maxChildReads = 4))
        verify(root, times(4)).getChild(anyInt())
        assertEquals(ComputerUseSurfaceScan.MissingChild, scanComputerUseSurface(node("layout changing", 1)))
        val oversized = node("a".repeat(1024 * 1024) + "password")
        assertEquals(ComputerUseSurfaceScan.Incomplete, scanComputerUseSurface(oversized))
        val budget = ComputerUseTextBudget(3)
        assertTrue(budget.accept("ab"))
        assertFalse(budget.accept("cd"))
    }

    @Test fun transientPasswordAndSourceMetadataAreInspectedBeforeCoalescing() {
        val event = mock(AccessibilityEvent::class.java)
        `when`(event.isPassword).thenReturn(true)
        assertTrue(unsafeComputerUseEvent(event))
        `when`(event.isPassword).thenReturn(false)
        `when`(event.contentDescription).thenReturn("security key")
        assertTrue(unsafeComputerUseEvent(event))
        `when`(event.contentDescription).thenReturn(null)
        val source = node("entry")
        `when`(source.viewIdResourceName).thenReturn("app:id/pin_input")
        `when`(event.source).thenReturn(source)
        assertTrue(unsafeComputerUseEvent(event))
        verify(source).recycle()
    }
}
