package com.lingxi.code.conversation

/**
 * Immutable per-turn rows. Each edit copies only the search paths in two AVL
 * trees. Positions grow in insertion order, so snapshots that differ at a late
 * position also compare quickly by skipping equal subtrees by identity.
 */
internal class IndexedToolRows private constructor(
    private val positions: Node<String, Int>?,
    private val rows: Node<Int, AgentToolRunState>?,
    override val size: Int,
) : AbstractList<AgentToolRunState>(), RandomAccess {
    override fun get(index: Int): AgentToolRunState =
        rows?.get(index) ?: throw IndexOutOfBoundsException("Tool index $index, size $size")

    fun indexOfId(id: String): Int = positions?.get(id) ?: -1

    fun put(index: Int, row: AgentToolRunState): IndexedToolRows =
        if (index < 0) append(row) else IndexedToolRows(positions, rows.put(index, row), size)

    private fun append(row: AgentToolRunState): IndexedToolRows {
        // Restored or caller-supplied lists may have duplicate ids. Match the
        // first occurrence without dropping any rows from the transcript.
        val next = if (positions?.get(row.id) == null) positions.put(row.id, size) else positions
        return IndexedToolRows(next, rows.put(size, row), size + 1)
    }

    override fun equals(other: Any?): Boolean =
        if (other is IndexedToolRows) rows == other.rows else super.equals(other)

    override fun hashCode(): Int = super.hashCode()

    companion object {
        fun from(rows: List<AgentToolRunState>): IndexedToolRows =
            rows as? IndexedToolRows ?: rows.fold(IndexedToolRows(null, null, 0)) { result, row -> result.append(row) }
    }
}

private data class Node<K : Comparable<K>, V>(
    val key: K,
    val value: V,
    val left: Node<K, V>? = null,
    val right: Node<K, V>? = null,
) {
    val height: Int = 1 + maxOf(left?.height ?: 0, right?.height ?: 0)
    private val balance get() = (left?.height ?: 0) - (right?.height ?: 0)

    operator fun get(target: K): V? {
        val comparison = target.compareTo(key)
        return when {
            comparison < 0 -> left?.get(target)
            comparison > 0 -> right?.get(target)
            else -> value
        }
    }

    private fun rotateRight() = left!!.copy(right = copy(left = left.right))
    private fun rotateLeft() = right!!.copy(left = copy(right = right.left))

    fun balanced(): Node<K, V> = when {
        balance > 1 -> if (left!!.balance < 0) copy(left = left.rotateLeft()).rotateRight() else rotateRight()
        balance < -1 -> if (right!!.balance > 0) copy(right = right.rotateRight()).rotateLeft() else rotateLeft()
        else -> this
    }
}

private fun <K : Comparable<K>, V> Node<K, V>?.put(key: K, value: V): Node<K, V> {
    if (this == null) return Node(key, value)
    val comparison = key.compareTo(this.key)
    return when {
        comparison < 0 -> copy(left = left.put(key, value)).balanced()
        comparison > 0 -> copy(right = right.put(key, value)).balanced()
        else -> copy(value = value)
    }
}
