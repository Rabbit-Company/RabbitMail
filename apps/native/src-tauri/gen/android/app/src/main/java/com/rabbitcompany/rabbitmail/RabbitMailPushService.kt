package com.rabbitcompany.rabbitmail

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

object PushStore {
    const val INSTANCE = "default"
    const val MAILBOX_EXTRA = "com.rabbitcompany.rabbitmail.mailbox"
    private const val CHANNEL = "mail"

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
        return when {
            payload.optString("type") == "test" -> "RabbitMail" to "Notifications work for $mailbox"
            from.isNotEmpty() -> from to payload.optString("subject").ifEmpty { "No subject" }
            source.isNotEmpty() -> (if (count == 1) "New mail in $source" else "$count new messages in $source") to mailbox
            else -> (if (count == 1) "New mail" else "$count new messages") to mailbox
        }
    }

    fun show(context: Context, payload: JSONObject) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
        channel(context)
        val mailbox = payload.optString("mailbox")
        val (title, body) = text(payload)
        val open = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(MAILBOX_EXTRA, mailbox)
        val id = if (payload.has("from")) System.currentTimeMillis().toInt() else mailbox.hashCode()
        val tap = PendingIntent.getActivity(context, id, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setSubText(if (payload.has("from")) mailbox else null)
            .setCategory(NotificationCompat.CATEGORY_EMAIL)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(tap)
            .build()
        try {
            NotificationManagerCompat.from(context).notify(id, notification)
        } catch (_: SecurityException) {
        }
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
