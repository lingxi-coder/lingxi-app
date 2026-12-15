package com.lingxi.code.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.dp

/** Use the same corners for Material components and custom workspace surfaces. */
object LXRadius {
    val pill = RoundedCornerShape(6.dp)        // chips / pills
    val iconTile = RoundedCornerShape(12.dp)    // settings-row leading icon tiles
    val field = RoundedCornerShape(10.dp)     // fields and navigation rows
    val card = RoundedCornerShape(16.dp)       // grouped setting cards
    val bubble = RoundedCornerShape(16.dp)     // chat message bubbles
    val composer = RoundedCornerShape(20.dp)
    val full = RoundedCornerShape(percent = 50) // switches / fully-rounded
}

/** Material's shape scale is shared by native controls and surfaces. */
val LXShapes = Shapes(
    extraSmall = LXRadius.pill,
    small = LXRadius.field,
    medium = LXRadius.iconTile,
    large = LXRadius.card,
)
