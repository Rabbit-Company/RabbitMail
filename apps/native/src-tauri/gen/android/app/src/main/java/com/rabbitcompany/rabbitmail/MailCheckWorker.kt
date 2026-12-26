package com.rabbitcompany.rabbitmail

import android.content.Context
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.io.File
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

object MailCheckNative {
    @Volatile
    private var loaded = false

    @Synchronized
    fun load() {
        if (!loaded) {
            System.loadLibrary("rabbitmail_lib")
            loaded = true
        }
    }

    @JvmStatic
    external fun check(input: String): String?
}

object MailCheck {
    private const val WORK = "rabbitmail-mail-check"
    private val ID = Regex("^[a-z0-9]{8,32}$")

    fun preferences(context: Context) = context.getSharedPreferences("rabbitmail-mail-check", Context.MODE_PRIVATE)

    fun start(context: Context, directory: String) {
        preferences(context).edit().putString("directory", directory).apply()
        val request = PeriodicWorkRequest.Builder(MailCheckWorker::class.java, 15, TimeUnit.MINUTES)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(WORK, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    fun stop(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(WORK)
        preferences(context).edit().clear().apply()
    }

    fun accounts(context: Context, directory: String): JSONArray {
        val stored = preferences(context)
        val list = JSONArray()
        val files = File(directory).listFiles { file -> file.isFile && file.name.endsWith(".json") } ?: return list
        for (file in files) {
            val id = file.name.removeSuffix(".json")
            if (!ID.matches(id)) continue
            val entry = JSONObject().put("id", id)
            try {
                SecretStore.get(context, "account:$id:imap")?.let { entry.put("imapPassword", it) }
                SecretStore.get(context, "account:$id:refresh")?.let { entry.put("refreshToken", it) }
            } catch (_: Exception) {
            }
            if (stored.contains("validity:$id")) {
                entry.put("uidValidity", stored.getLong("validity:$id", 0))
                entry.put("uidNext", stored.getLong("next:$id", 0))
            }
            list.put(entry)
        }
        return list
    }
}

class MailCheckWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result {
        val context = applicationContext
        val directory = MailCheck.preferences(context).getString("directory", null) ?: return Result.success()
        val accounts = MailCheck.accounts(context, directory)
        if (accounts.length() == 0) return Result.success()
        val output = try {
            MailCheckNative.load()
            MailCheckNative.check(JSONObject().put("directory", directory).put("accounts", accounts).toString()) ?: return Result.retry()
        } catch (_: Throwable) {
            return Result.retry()
        }
        val foreground = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        val results = try {
            JSONArray(output)
        } catch (_: Exception) {
            return Result.retry()
        }
        val editor = MailCheck.preferences(context).edit()
        for (index in 0 until results.length()) {
            val result = results.optJSONObject(index) ?: continue
            val id = result.optString("id")
            result.optString("refreshToken").takeIf { it.isNotEmpty() && result.has("refreshToken") && !result.isNull("refreshToken") }?.let {
                try {
                    SecretStore.set(context, "account:$id:refresh", it)
                } catch (_: Exception) {
                }
            }
            if (!result.isNull("uidValidity") && result.has("uidValidity")) {
                editor.putLong("validity:$id", result.getLong("uidValidity"))
                editor.putLong("next:$id", result.getLong("uidNext"))
            }
            val count = result.optInt("count", 0)
            if (count > 0 && !foreground) {
                val payload = JSONObject().put("mailbox", result.optString("email")).put("count", count)
                if (count == 1) {
                    result.optString("from").takeIf { it.isNotEmpty() && !result.isNull("from") }?.let { payload.put("from", it) }
                    result.optString("subject").takeIf { !result.isNull("subject") }?.let { payload.put("subject", it) }
                }
                PushStore.show(context, payload)
            }
        }
        editor.apply()
        return Result.success()
    }
}
