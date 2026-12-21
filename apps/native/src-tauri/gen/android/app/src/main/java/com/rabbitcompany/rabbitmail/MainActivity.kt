package com.rabbitcompany.rabbitmail

import android.content.Intent
import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    rememberMailbox(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    rememberMailbox(intent)
  }

  private fun rememberMailbox(intent: Intent?) {
    intent?.getStringExtra(PushStore.MAILBOX_EXTRA)?.let { PushStore.openedMailbox = it }
  }
}
