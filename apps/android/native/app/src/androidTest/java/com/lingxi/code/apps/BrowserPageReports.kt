package com.lingxi.code.apps

import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URLEncoder
import java.util.UUID

/** Test-only page evidence independent of Chrome's virtual accessibility nodes and alert UI. */
internal class BrowserPageReports : Closeable {
    private val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1")).apply { soTimeout = 500 }
    private val route = "/${UUID.randomUUID()}"

    // A form is permitted by the static app sandbox. HTTP 204 keeps the same
    // document and its focused picker button alive for a real keyboard gesture.
    // The cross-port POST can have a null Origin header under same-origin
    // referrer policy, so include the actual page origin and run in each value.
    val script = """
        function report(phase, value) {
          const form = document.createElement('form');
          form.hidden = true;
          form.method = 'POST';
          form.action = 'http://127.0.0.1:${server.localPort}$route';
          const field = document.createElement('input');
          field.name = 'report';
          field.value = [location.origin, location.pathname.split('/')[2], phase, value].join('|');
          form.append(field);
          document.body.append(form);
          form.submit();
        }
    """.trimIndent()

    fun receive(origin: String, runId: String, phase: String, value: String): Boolean {
        val expected = "report=" + URLEncoder.encode("$origin|$runId|$phase|$value", "UTF-8")
        try {
            server.accept().use { socket ->
                socket.soTimeout = 1_500
                val input = socket.getInputStream().buffered()
                val headers = StringBuilder()
                while (!headers.endsWith("\r\n\r\n")) {
                    val byte = input.read()
                    if (byte < 0 || headers.length >= 8192) return false
                    headers.append(byte.toChar())
                }
                val lines = headers.toString().split("\r\n")
                if (lines.first() != "POST $route HTTP/1.1") return false
                val length = lines.singleOrNull { it.startsWith("Content-Length:", ignoreCase = true) }
                    ?.substringAfter(':')?.trim()?.toIntOrNull()
                check(length == expected.length && expected.all { input.read() == it.code }) {
                    "Unexpected browser report at $phase"
                }
                socket.getOutputStream().apply {
                    write("HTTP/1.1 204 No Content\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".toByteArray())
                    flush()
                }
                return true
            }
        } catch (_: SocketTimeoutException) {
            return false
        }
    }

    override fun close() = server.close()
}
