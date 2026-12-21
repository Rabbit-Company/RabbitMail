package com.rabbitcompany.rabbitmail

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.Context
import android.graphics.Color
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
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
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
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
class PushArgs {
    var vapid: String = ""
}

@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")])
class RabbitMailPlugin(private val activity: Activity) : Plugin(activity) {
    private val preferences by lazy { activity.getSharedPreferences("rabbitmail-sessions", Context.MODE_PRIVATE) }
    private var pendingFile: ByteArray? = null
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

    private fun sessionName(server: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(server.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(digest, Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val alias = "com.rabbitcompany.rabbitmail.session"
        val existing = store.getKey(alias, null) as? SecretKey
        if (existing != null) return existing
        val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply { init(spec) }
            .generateKey()
    }

    @Command
    fun sessionToken(invoke: Invoke) {
        val args = invoke.parseArgs(SessionArgs::class.java)
        try {
            val sealed = preferences.getString(sessionName(args.server), null)
            val token = sealed?.let {
                val data = Base64.decode(it, Base64.NO_WRAP)
                require(data.size > 12)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, data.copyOfRange(0, 12)))
                String(cipher.doFinal(data.copyOfRange(12, data.size)), Charsets.UTF_8)
            }
            invoke.resolve(JSObject().apply { put("token", token) })
        } catch (_: Exception) {
            invoke.reject("The Android key store could not read this session")
        }
    }

    @Command
    fun setSessionToken(invoke: Invoke) {
        val args = invoke.parseArgs(SessionArgs::class.java)
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key())
            val encrypted = cipher.doFinal(args.token.toByteArray(Charsets.UTF_8))
            val sealed = Base64.encodeToString(cipher.iv + encrypted, Base64.NO_WRAP)
            if (preferences.edit().putString(sessionName(args.server), sealed).commit()) invoke.resolve()
            else invoke.reject("The Android key store could not save this session")
        } catch (_: Exception) {
            invoke.reject("The Android key store could not save this session")
        }
    }

    @Command
    fun clearSessionToken(invoke: Invoke) {
        val args = invoke.parseArgs(SessionArgs::class.java)
        if (preferences.edit().remove(sessionName(args.server)).commit()) invoke.resolve()
        else invoke.reject("The Android key store could not remove this session")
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
    fun openedMailbox(invoke: Invoke) {
        val mailbox = PushStore.openedMailbox
        PushStore.openedMailbox = null
        invoke.resolve(JSObject().apply { put("mailbox", mailbox) })
    }
}
