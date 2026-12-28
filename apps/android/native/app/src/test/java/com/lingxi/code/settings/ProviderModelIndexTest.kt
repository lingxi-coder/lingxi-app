package com.lingxi.code.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class ProviderModelIndexTest {
    private fun availability(id: String) = ProviderAccountModelAvailability(
        "provider", "binding", id, listOf("first"), listOf("first"), emptyList(), emptyList(),
    )

    @Test fun preservesFirstAvailabilityAndCatalogThenHostOrder() {
        val catalogRow = availability("catalog")
        val projected = availability("host")
        val index = ProviderModelIndex(
            listOf("unverified", "catalog", "catalog"),
            listOf(
                projected, catalogRow, availability("other"),
                projected.copy(eligibleAccountIds = emptyList()),
                catalogRow.copy(eligibleAccountIds = emptyList()),
            ),
        )
        assertEquals(listOf("unverified", "catalog", "host", "other"), index.allModelIds)
        assertEquals(listOf("host", "other"), index.projectedModels.map { it.modelId })
        assertSame(catalogRow, index.availabilityById["catalog"])
        assertSame(projected, index.projectedModels.first())
    }

    @Test fun largeOverlappingListsProduceOneRowPerModel() {
        val index = ProviderModelIndex(
            (0 until 2000).map { "model-$it" },
            (1000 until 3000).map { availability("model-$it") },
        )
        assertEquals((0 until 3000).map { "model-$it" }, index.allModelIds)
        assertEquals((2000 until 3000).map { "model-$it" }, index.projectedModels.map { it.modelId })
    }
}
