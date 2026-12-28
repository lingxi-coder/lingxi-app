package com.lingxi.code.computeruse

import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

internal const val COMPUTER_USE_MAX_DEPTH = 50
internal const val MAX_SECURITY_NODES = 2_000
internal const val MAX_SECURITY_CHILD_READS = 4_000
private const val MAX_SECURITY_CHARACTERS = 1024 * 1024
internal const val MAX_EVENT_CHARACTERS = 32 * 1024

internal enum class ComputerUseSurfaceScan {
    Safe, Sensitive, Incomplete, MissingChild
}

/** Charge the whole value before any regex or identity string is built. Never test a prefix. */
internal class ComputerUseTextBudget(private var remaining: Int) {
    fun accept(value: CharSequence?): Boolean {
        if (value == null) return true
        if (value.length > remaining) return false
        remaining -= value.length
        return true
    }

    fun checkNode(node: AccessibilityNodeInfo): ComputerUseSurfaceScan {
        if (!accept(node.text) || !accept(node.contentDescription) || !accept(node.hintText) ||
            !accept(node.viewIdResourceName) || !accept(node.packageName) || !accept(node.className)
        ) return ComputerUseSurfaceScan.Incomplete
        if (ComputerUseSecurity.isSensitiveNode(node) ||
            ComputerUseSecurity.hasProtectedText(node.text) ||
            ComputerUseSecurity.hasProtectedText(node.contentDescription)
        ) return ComputerUseSurfaceScan.Sensitive
        return ComputerUseSurfaceScan.Safe
    }
}

/** Inspect the event before it is recycled, even when its generation is already queued. */
internal fun unsafeComputerUseEvent(event: AccessibilityEvent): Boolean {
    if (event.isPassword) return true
    val budget = ComputerUseTextBudget(MAX_EVENT_CHARACTERS)
    fun unsafe(text: CharSequence?) = !budget.accept(text) || ComputerUseSecurity.hasProtectedText(text)
    if (unsafe(event.contentDescription) || unsafe(event.beforeText) ||
        event.text.size > 64 || event.text.any(::unsafe)
    ) return true
    val source = event.source ?: return false
    return try {
        budget.checkNode(source) != ComputerUseSurfaceScan.Safe
    } finally {
        source.recycle()
    }
}

/**
 * One walk for security and optional observation. The visitor may prune its own output
 * (hidden or foreign subtrees, byte limit, a match) but never the security traversal.
 * The path is scratch space and must be copied before retaining a node reference.
 */
internal fun scanComputerUseSurface(
    root: AccessibilityNodeInfo,
    maxChildReads: Int = MAX_SECURITY_CHILD_READS,
    visitor: ((AccessibilityNodeInfo, Int, IntArray) -> Boolean)? = null,
): ComputerUseSurfaceScan {
    var visited = 0
    var childReads = 0
    var missingChild = false
    val budget = ComputerUseTextBudget(MAX_SECURITY_CHARACTERS)
    val path = IntArray(COMPUTER_USE_MAX_DEPTH)
    fun collect(node: AccessibilityNodeInfo, depth: Int, observe: Boolean): ComputerUseSurfaceScan {
        if (++visited > MAX_SECURITY_NODES) return ComputerUseSurfaceScan.Incomplete
        val result = budget.checkNode(node)
        if (result != ComputerUseSurfaceScan.Safe) return result
        val observeChildren = observe && visitor?.invoke(node, depth, path) == true
        for (index in 0 until node.childCount) {
            if (depth >= COMPUTER_USE_MAX_DEPTH || visited >= MAX_SECURITY_NODES ||
                ++childReads > maxChildReads
            ) return ComputerUseSurfaceScan.Incomplete
            val child = node.getChild(index)
            if (child == null) {
                missingChild = true
                continue // Still inspect other siblings for sensitive content.
            }
            try {
                path[depth] = index
                val childResult = collect(child, depth + 1, observeChildren)
                if (childResult != ComputerUseSurfaceScan.Safe) return childResult
            } finally {
                child.recycle()
            }
        }
        return ComputerUseSurfaceScan.Safe
    }
    val result = collect(root, 0, visitor != null)
    return if (result == ComputerUseSurfaceScan.Safe && missingChild) ComputerUseSurfaceScan.MissingChild else result
}
