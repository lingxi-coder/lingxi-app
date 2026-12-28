package com.lingxi.code.computeruse

import android.os.Build
import android.view.accessibility.AccessibilityNodeInfo
import com.lingxi.code.bindings.android.AndroidComputerUseFfiException
import org.json.JSONObject

internal enum class ComputerUseRisk {
    Normal,
    ConfirmEveryTime,
    Blocked,
}

internal enum class ComputerUseObservedPackagePolicy {
    Allowed,
    BlockActions,
    StopSession,
}

internal object ComputerUseSecurity {
    fun isSelectableApp(packageName: String, host: String): Boolean =
        packageName.isNotBlank() && packageName != host && packageName != SYSTEM_UI_PACKAGE &&
            !isHardBlockedPackage(packageName)

    fun validGrants(grants: List<ComputerUseGrant>, host: String, includeSystemUi: Boolean): Boolean =
        grants.isNotEmpty() && grants.distinctBy { it.packageName }.size == grants.size &&
            grants.any { it.systemUi } == includeSystemUi && grants.all {
                if (it.systemUi) it.packageName == SYSTEM_UI_PACKAGE else isSelectableApp(it.packageName, host)
            }

    // Optional Rust fields are serialized as JSON null. Android's optString
    // would turn that into the literal token "null". An explicit token, even
    // with coordinates, must never silently select a different node.
    fun <T> actionTarget(
        action: JSONObject,
        byId: (String) -> T?,
        fallback: () -> T?,
    ): T? {
        if (action.isNull("node_id")) return fallback()
        return byId(action.getString("node_id"))
            ?: throw AndroidComputerUseFfiException.StaleNode("节点已过期，请重新读取 ui_tree")
    }

    fun requireSameTarget(expected: ComputerUseWindowTarget, actual: ComputerUseWindowTarget) {
        if (expected != actual) {
            throw AndroidComputerUseFfiException.StaleNode("目标应用或窗口已变化，请重新读取界面")
        }
    }

    private val protectedPackagePrefixes = listOf(
        "com.lingxi.code",
        "com.android.packageinstaller",
        "com.google.android.packageinstaller",
        "com.android.permissioncontroller",
        "com.google.android.permissioncontroller",
    )

    private val hardBlockedText = Regex(
        "(password|passcode|密码|口令|验证码|otp|one.?time|生物识别|指纹|face.?id|" +
            "支付密码|转账确认|确认付款|security key|安全密钥|unknown sources|未知来源|" +
            "accessibility|无障碍|device admin|设备管理|vpn)",
        RegexOption.IGNORE_CASE,
    )

    private val highRiskText = Regex(
        "(发送|发布|提交|拨打|呼叫|删除|清除|恢复出厂|转账|付款|购买|send|post|publish|" +
            "submit|call|delete|remove|factory reset|transfer|pay|purchase|install|uninstall)",
        RegexOption.IGNORE_CASE,
    )

    private val sensitiveFieldText = Regex(
        "((^|[^a-z0-9])(password|passcode|pin|otp|cvv|cvc|card[ _-]?number|" +
            "security[ _-]?code|id[ _-]?number)([^a-z0-9]|$)|" +
            "验证码|密码|口令|银行卡|安全码|身份证)",
        RegexOption.IGNORE_CASE,
    )

    fun isHardBlockedPackage(packageName: String): Boolean =
        protectedPackagePrefixes.any { packageName == it || packageName.startsWith("$it.") }

    /**
     * Accessibility events are a noisy observation stream, especially on OEM
     * Android builds where transient overlays report their own package. An
     * unselected package must never become controllable, but its event alone is
     * not proof that the user escaped the authorized app. Only intrinsically
     * protected packages terminate the whole session.
     */
    fun observedPackagePolicy(
        packageName: String,
        isAllowed: Boolean,
    ): ComputerUseObservedPackagePolicy = when {
        isHardBlockedPackage(packageName) -> ComputerUseObservedPackagePolicy.StopSession
        isAllowed -> ComputerUseObservedPackagePolicy.Allowed
        else -> ComputerUseObservedPackagePolicy.BlockActions
    }

    fun isHardBlockedSurface(
        packageName: String,
        visibleText: String = "",
        containsSensitiveNode: Boolean = false,
        scanTruncated: Boolean = false,
    ): Boolean =
        isHardBlockedPackage(packageName) ||
            containsSensitiveNode ||
            scanTruncated ||
            hardBlockedText.containsMatchIn(visibleText)

    fun hasProtectedText(text: CharSequence?): Boolean =
        text != null && hardBlockedText.containsMatchIn(text)

    fun isSensitiveNode(node: AccessibilityNodeInfo): Boolean {
        if (Build.VERSION.SDK_INT >= 34 && node.isAccessibilityDataSensitive) return true
        if (node.isPassword) return true
        val identity = buildString {
            append(node.viewIdResourceName.orEmpty())
            append(' ')
            append(node.hintText?.toString().orEmpty())
            append(' ')
            append(node.contentDescription?.toString().orEmpty())
        }
        return isSensitiveIdentity(identity)
    }

    internal fun isSensitiveIdentity(identity: String): Boolean =
        sensitiveFieldText.containsMatchIn(identity)

    fun hasActionLabel(action: JSONObject, node: JSONObject): Boolean {
        if (action.isNull("node_id")) return false
        val clickable = if (action.optString("type") == "long_press") "long_clickable" else "clickable"
        return node.optBoolean(clickable) && listOf("text", "content_description").any {
            !node.isNull(it) && node.optString(it).isNotBlank() && node.optString(it) != "[REDACTED]"
        }
    }

    fun isDistinctSwipe(action: JSONObject, touchSlop: Int): Boolean {
        val dx = action.getDouble("end_x") - action.getDouble("start_x")
        val dy = action.getDouble("end_y") - action.getDouble("start_y")
        return kotlin.math.hypot(dx, dy) > touchSlop
    }

    fun riskFor(
        actionType: String,
        nodeSummary: String,
        semanticsReliable: Boolean = true,
    ): ComputerUseRisk {
        if (hardBlockedText.containsMatchIn(nodeSummary)) return ComputerUseRisk.Blocked
        if (actionType == "enter" || highRiskText.containsMatchIn(nodeSummary)) {
            return ComputerUseRisk.ConfirmEveryTime
        }
        if (!semanticsReliable && actionType in setOf("tap", "long_press", "enter")) {
            return ComputerUseRisk.ConfirmEveryTime
        }
        return ComputerUseRisk.Normal
    }

    /**
     * The Direct build deliberately exposes the same host to foreground and
     * background engines. Access is still session-scoped: grants live only in
     * memory and every call must observe both an active state and a non-empty
     * grant set.
     */
    fun hasActiveAuthorization(
        sessionState: ComputerUseSessionState,
        hasGrants: Boolean,
    ): Boolean =
        hasGrants &&
            sessionState in setOf(
                ComputerUseSessionState.Active,
                ComputerUseSessionState.AwaitingApproval,
            )

    /**
     * Accessibility events for the visible software keyboard are attributed to
     * the IME package rather than to the allowed app behind it. The IME remains
     * non-controllable, but its transient window must not be mistaken for an
     * app authorization escape.
     */
    fun isConfiguredInputMethodPackage(
        packageName: String,
        configuredInputMethod: String?,
    ): Boolean =
        configuredInputMethod
            ?.substringBefore('/')
            ?.trim()
            ?.takeIf(String::isNotEmpty) == packageName

    fun requiredTier(actionType: String): ComputerUseTier = when (actionType) {
        "screenshot", "ui_tree", "find", "inspect", "wait_for", "wait_idle" ->
            ComputerUseTier.Read
        "tap", "long_press", "scroll", "swipe", "pinch" -> ComputerUseTier.Click
        else -> ComputerUseTier.Full
    }
}

internal fun Map<String, ComputerUseGrant>.coversRequest(
    packages: Collection<String>,
    tier: ComputerUseTier,
    includeSystemUi: Boolean,
): Boolean {
    fun covers(name: String) = get(name)?.let { it.tier >= tier } == true
    return (!includeSystemUi || (get(SYSTEM_UI_PACKAGE)?.systemUi == true && covers(SYSTEM_UI_PACKAGE))) &&
        packages.all(::covers)
}

// One action crosses the JNI boundary at a time. Runtime separately validates the
// total payload before starting any batch.
internal fun checkComputerUseText(text: String) {
    val limit = 16 * 1024
    if (text.length > limit || text.toByteArray(Charsets.UTF_8).size > limit) {
        throw AndroidComputerUseFfiException.Unsupported("set_text 最多支持 16 KiB UTF-8 文本")
    }
}
