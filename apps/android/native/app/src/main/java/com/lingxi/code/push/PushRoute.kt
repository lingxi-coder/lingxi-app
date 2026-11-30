package com.lingxi.code.push

import com.lingxi.code.navigation.DeepLink

/** Friends requests and Remote Control links outside the notification center. */
internal object PushRoute {
    fun link(route: String?): String? {
        if (route == null) return null
        val allowed = route == "friend/requests" || route.startsWith("remote/")
        if (!allowed) return null
        val link = "lingxi://$route"
        return link.takeIf { DeepLink.parse(it) != null }
    }
}
