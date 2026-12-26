package com.rabbitcompany.rabbitmail

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Typeface
import android.text.Spannable
import android.text.SpannableStringBuilder
import android.text.style.StyleSpan
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

object PushStore {
    const val INSTANCE = "default"
    const val MAILBOX_EXTRA = "com.rabbitcompany.rabbitmail.mailbox"
    private const val CHANNEL = "mail"
    private const val MAX_COUNT = 999_999
    private const val MAX_LINES = 5

    @Volatile
    var openedMailbox: String? = null

    private fun preferences(context: Context) = context.getSharedPreferences("rabbitmail-push", Context.MODE_PRIVATE)

    fun saveEndpoint(context: Context, url: String, pubKey: String, auth: String) {
        preferences(context).edit().putString("endpoint", url).putString("p256dh", pubKey).putString("auth", auth).remove("error").apply()
    }

    fun saveError(context: Context, error: String) {
        preferences(context).edit().remove("endpoint").putString("error", error).apply()
    }

    fun clear(context: Context) {
        preferences(context).edit().clear().apply()
    }

    fun status(context: Context): Map<String, String?> {
        val stored = preferences(context)
        return mapOf(
            "endpoint" to stored.getString("endpoint", null),
            "p256dh" to stored.getString("p256dh", null),
            "auth" to stored.getString("auth", null),
            "error" to stored.getString("error", null),
        )
    }

    private fun channel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL) == null) {
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "New mail", NotificationManager.IMPORTANCE_HIGH))
        }
    }

    private fun text(payload: JSONObject): Pair<String, String> {
        val mailbox = payload.optString("mailbox")
        val count = payload.optInt("count", 1)
        val from = payload.optString("from")
        val source = payload.optString("source")
        val reason = payload.optString("reason")
        return when {
            payload.optString("type") == "test" -> "RabbitMail" to "Notifications work for $mailbox"
            reason == "snooze" -> (if (count == 1) "A snoozed message is back" else "$count snoozed messages are back") to mailbox
            reason == "follow-up" -> (if (count == 1) "No reply yet" else "$count messages have no reply yet") to mailbox
            from.isNotEmpty() -> from to payload.optString("subject").ifEmpty { "No subject" }
            source.isNotEmpty() -> (if (count == 1) "New mail in $source" else "$count new messages in $source") to mailbox
            else -> (if (count == 1) "New mail" else "$count new messages") to mailbox
        }
    }

    private fun badge(context: Context) = context.getSharedPreferences("rabbitmail-badge", Context.MODE_PRIVATE)

    private fun mailboxId(mailbox: String) = "mail:$mailbox".hashCode()

    private fun tapIntent(context: Context, mailbox: String, id: Int): PendingIntent {
        val open = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(MAILBOX_EXTRA, mailbox)
        return PendingIntent.getActivity(context, id, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun post(context: Context, id: Int, notification: Notification) {
        try {
            NotificationManagerCompat.from(context).notify(id, notification)
        } catch (_: SecurityException) {
        }
    }

    private fun showing(context: Context, id: Int): Boolean =
        context.getSystemService(NotificationManager::class.java).activeNotifications.any { it.id == id }

    private fun line(entry: JSONObject): CharSequence {
        val from = entry.optString("from")
        return SpannableStringBuilder().apply {
            append(from, StyleSpan(Typeface.BOLD), Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
            append("  ")
            append(entry.optString("subject").ifEmpty { "No subject" })
        }
    }

    fun show(context: Context, payload: JSONObject) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
        channel(context)
        val mailbox = payload.optString("mailbox")
        val separate = when {
            payload.optString("type") == "test" -> "test"
            payload.optString("reason") == "follow-up" -> "follow-up"
            else -> null
        }
        if (separate != null) {
            val (title, body) = text(payload)
            val id = "$separate:$mailbox".hashCode()
            post(context, id, builder(context, mailbox, id).setContentTitle(title).setContentText(body).build())
            return
        }
        val id = mailboxId(mailbox)
        val store = badge(context)
        val active = showing(context, id)
        val count = payload.optInt("count", 1).coerceIn(1, MAX_COUNT)
        val fresh = ((if (active) store.getInt("new:$mailbox", 0) else 0) + count).coerceAtMost(MAX_COUNT)
        val unread = (store.getInt("count:$mailbox", 0) + count).coerceAtMost(MAX_COUNT)
        val previous = if (active) {
            try {
                JSONArray(store.getString("lines:$mailbox", "[]"))
            } catch (_: Exception) {
                JSONArray()
            }
        } else {
            JSONArray()
        }
        val lines = JSONArray()
        if (payload.has("from")) lines.put(JSONObject().put("from", payload.optString("from")).put("subject", payload.optString("subject")))
        for (index in 0 until previous.length()) {
            if (lines.length() >= MAX_LINES) break
            previous.optJSONObject(index)?.let { lines.put(it) }
        }
        store.edit()
            .putInt("count:$mailbox", unread)
            .putInt("new:$mailbox", fresh)
            .putString("lines:$mailbox", lines.toString())
            .apply()

        val (title, body) = if (fresh == count) text(payload) else "$fresh new messages" to mailbox
        val notification = builder(context, mailbox, id)
            .setContentTitle(title)
            .setContentText(body)
            .setSubText(if (fresh == count && payload.has("from")) mailbox else null)
            .setNumber(unread)
            .apply {
                if (fresh > count && lines.length() > 0) {
                    val style = NotificationCompat.InboxStyle().setBigContentTitle(title).setSummaryText(mailbox)
                    for (index in 0 until lines.length()) style.addLine(line(lines.getJSONObject(index)))
                    setStyle(style)
                }
            }
            .build()
        post(context, id, notification)
    }

    private fun builder(context: Context, mailbox: String, id: Int) = NotificationCompat.Builder(context, CHANNEL)
        .setSmallIcon(R.drawable.ic_notification)
        .setCategory(NotificationCompat.CATEGORY_EMAIL)
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setAutoCancel(true)
        .setContentIntent(tapIntent(context, mailbox, id))

    fun setCounts(context: Context, counts: JSONObject, seen: String?, clearAll: Boolean) {
        val store = badge(context)
        val editor = store.edit()
        val manager = NotificationManagerCompat.from(context)
        val cleared = mutableSetOf<String>()
        store.all.keys.filter { it.startsWith("count:") }.forEach { editor.remove(it) }
        if (clearAll) {
            store.all.keys.filter { it.startsWith("lines:") }.forEach { cleared.add(it.removePrefix("lines:")) }
        }
        for (mailbox in counts.keys()) {
            val count = counts.optInt(mailbox, -1)
            if (count < 0) continue
            editor.putInt("count:$mailbox", count.coerceAtMost(MAX_COUNT))
            if (count == 0) cleared.add(mailbox)
        }
        seen?.let { cleared.add(it) }
        for (mailbox in cleared) {
            manager.cancel(mailboxId(mailbox))
            editor.remove("lines:$mailbox").remove("new:$mailbox")
        }
        editor.apply()
    }
}

class RabbitMailPushService : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        if (keys == null) PushStore.saveError(this, "The UnifiedPush app does not support encrypted messages")
        else PushStore.saveEndpoint(this, endpoint.url, keys.pubKey, keys.auth)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) return
        try {
            PushStore.show(this, JSONObject(String(message.content, Charsets.UTF_8)))
        } catch (_: Exception) {
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        PushStore.saveError(
            this,
            when (reason) {
                FailedReason.NETWORK -> "The UnifiedPush app could not reach its server"
                FailedReason.ACTION_REQUIRED -> "Open the UnifiedPush app to finish its setup"
                FailedReason.VAPID_REQUIRED -> "The UnifiedPush app rejected the server key"
                else -> "The UnifiedPush app could not register RabbitMail"
            },
        )
    }

    override fun onUnregistered(instance: String) {
        PushStore.clear(this)
    }
}
