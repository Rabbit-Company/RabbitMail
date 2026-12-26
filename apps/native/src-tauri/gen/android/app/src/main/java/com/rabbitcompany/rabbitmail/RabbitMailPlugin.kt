package com.rabbitcompany.rabbitmail

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.util.Base64
import android.view.View
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.PermissionState
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush

@InvokeArg
class SessionArgs {
    var server: String = ""
    var token: String = ""
}

@InvokeArg
class SaveFileArgs {
    var name: String = "message.eml"
    var mimeType: String = "application/octet-stream"
    var base64: String = ""
}

@InvokeArg
class BarsArgs {
    var dark: Boolean = false
    var color: String = "#ffffff"
}

@InvokeArg
class MailCheckArgs {
    var enabled: Boolean = false
    var directory: String = ""
}

@InvokeArg
class BadgeArgs {
    var counts: String = "{}"
    var seen: String? = null
    var clearAll: Boolean = false
}

@InvokeArg
class PushArgs {
    var vapid: String = ""
}

@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")])
class RabbitMailPlugin(private val activity: Activity) : Plugin(activity) {
    private var pendingFile: ByteArray? = null
    private var pendingMailCheck = ""
    private var pendingVapid = ""

    override fun load(webView: WebView) {
        val content = activity.findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, keyboard.bottom))
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(content)
    }

    @Command
    fun sessionToken(invoke: Invoke) {
        val args = invoke.parseArgs(SessionArgs::class.java)
        try {
            invoke.resolve(JSObject().apply { put("token", SecretStore.get(activity, args.server)) })
        } catch (_: Exception) {
            invoke.reject("The Android key store could not read this session")
        }
    }

    @Command
    fun setSessionToken(invoke: Invoke) {
        val args = invoke.parseArgs(SessionArgs::class.java)
        try {
            if (SecretStore.set(activity, args.server, args.token)) invoke.resolve()
            else invoke.reject("The Android key store could not save this session")
        } catch (_: Exception) {
            invoke.reject("The Android key store could not save this session")
        }
    }

    @Command
    fun clearSessionToken(invoke: Invoke) {
        val args = invoke.parseArgs(SessionArgs::class.java)
        if (SecretStore.clear(activity, args.server)) invoke.resolve()
        else invoke.reject("The Android key store could not remove this session")
    }

    @Command
    fun setMailCheck(invoke: Invoke) {
        val args = invoke.parseArgs(MailCheckArgs::class.java)
        if (!args.enabled) {
            MailCheck.stop(activity)
            return invoke.resolve(JSObject().apply { put("enabled", false) })
        }
        pendingMailCheck = args.directory
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", invoke, "mailCheckPermission")
        } else {
            startMailCheck(invoke)
        }
    }

    @PermissionCallback
    fun mailCheckPermission(invoke: Invoke) {
        if (getPermissionState("notifications") != PermissionState.GRANTED) {
            invoke.reject("Notifications are turned off for RabbitMail in Android settings")
        } else {
            startMailCheck(invoke)
        }
    }

    private fun startMailCheck(invoke: Invoke) {
        val directory = pendingMailCheck
        if (directory.isEmpty()) return invoke.reject("The account folder is unknown")
        MailCheck.start(activity, directory)
        invoke.resolve(JSObject().apply { put("enabled", true) })
    }

    @Command
    fun setBars(invoke: Invoke) {
        val args = invoke.parseArgs(BarsArgs::class.java)
        activity.runOnUiThread {
            try {
                val color = Color.parseColor(args.color)
                activity.findViewById<View>(android.R.id.content).setBackgroundColor(color)
                activity.window.decorView.setBackgroundColor(color)
                WindowCompat.getInsetsController(activity.window, activity.window.decorView).apply {
                    isAppearanceLightStatusBars = !args.dark
                    isAppearanceLightNavigationBars = !args.dark
                }
                invoke.resolve()
            } catch (_: Exception) {
                invoke.reject("Could not set Android system bars")
            }
        }
    }

    @Command
    fun moveToBack(invoke: Invoke) {
        activity.runOnUiThread {
            activity.moveTaskToBack(true)
            invoke.resolve()
        }
    }

    @Command
    fun saveFile(invoke: Invoke) {
        val args = invoke.parseArgs(SaveFileArgs::class.java)
        try {
            pendingFile = Base64.decode(args.base64, Base64.DEFAULT)
        } catch (_: Exception) {
            return invoke.reject("The file could not be decoded")
        }
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(args.mimeType)
            .putExtra(Intent.EXTRA_TITLE, args.name)
        startActivityForResult(invoke, intent, "fileSaved")
    }

    @ActivityCallback
    fun fileSaved(invoke: Invoke, result: ActivityResult) {
        val data = pendingFile
        pendingFile = null
        val target = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || target == null || data == null) {
            invoke.resolve(JSObject().apply { put("saved", false) })
            return
        }
        try {
            activity.contentResolver.openOutputStream(target, "wt")?.use { it.write(data) }
                ?: return invoke.reject("The file could not be opened")
            invoke.resolve(JSObject().apply { put("saved", true) })
        } catch (_: Exception) {
            invoke.reject("The file could not be saved")
        }
    }

    @Command
    fun pushRegister(invoke: Invoke) {
        val args = invoke.parseArgs(PushArgs::class.java)
        if (!Regex("^[A-Za-z0-9_-]{87}$").matches(args.vapid)) return invoke.reject("The server push key is invalid")
        pendingVapid = args.vapid
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", invoke, "notificationPermission")
        } else {
            registerPush(invoke)
        }
    }

    @PermissionCallback
    fun notificationPermission(invoke: Invoke) {
        if (getPermissionState("notifications") != PermissionState.GRANTED) {
            invoke.reject("Notifications are turned off for RabbitMail in Android settings")
        } else {
            registerPush(invoke)
        }
    }

    private fun registerPush(invoke: Invoke) {
        val vapid = pendingVapid
        activity.runOnUiThread {
            UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { success ->
                if (!success) {
                    invoke.reject("Install a UnifiedPush app such as ntfy to get notifications")
                } else {
                    PushStore.clear(activity)
                    UnifiedPush.register(activity, PushStore.INSTANCE, "RabbitMail", vapid)
                    invoke.resolve()
                }
            }
        }
    }

    @Command
    fun pushStatus(invoke: Invoke) {
        val status = PushStore.status(activity)
        invoke.resolve(JSObject().apply { status.forEach { (key, value) -> put(key, value) } })
    }

    @Command
    fun pushUnregister(invoke: Invoke) {
        UnifiedPush.unregister(activity, PushStore.INSTANCE)
        PushStore.clear(activity)
        invoke.resolve()
    }

    @Command
    fun setBadge(invoke: Invoke) {
        val args = invoke.parseArgs(BadgeArgs::class.java)
        try {
            PushStore.setCounts(activity, JSONObject(args.counts), args.seen, args.clearAll)
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("The unread counts are invalid")
        }
    }

    @Command
    fun openedMailbox(invoke: Invoke) {
        val mailbox = PushStore.openedMailbox
        PushStore.openedMailbox = null
        invoke.resolve(JSObject().apply { put("mailbox", mailbox) })
    }
}
