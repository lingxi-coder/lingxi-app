package com.lingxi.code.computeruse

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.res.stringResource
import com.lingxi.code.R

@Composable
fun ComputerUseApprovalDialog() {
    val approval by ComputerUseFeatureProvider.pendingApproval.collectAsState()
    val pending = approval ?: return
    fun resolve(allowed: Boolean) = ComputerUseFeatureProvider.resolveApproval(pending.id, allowed)
    AlertDialog(
        onDismissRequest = { resolve(false) },
        title = { Text(stringResource(R.string.computeruse_approval_title)) },
        text = {
            Text(
                stringResource(
                    R.string.computeruse_approval_body_fmt,
                    pending.targetPackage,
                    pending.summary,
                ),
            )
        },
        confirmButton = {
            TextButton(onClick = { resolve(true) }) {
                Text(stringResource(R.string.computeruse_approval_allow_once))
            }
        },
        dismissButton = {
            TextButton(onClick = { resolve(false) }) {
                Text(stringResource(R.string.permission_deny))
            }
        },
    )
}
