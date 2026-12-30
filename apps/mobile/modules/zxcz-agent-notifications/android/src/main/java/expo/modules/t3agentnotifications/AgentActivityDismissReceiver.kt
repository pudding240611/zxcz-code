package expo.modules.t3agentnotifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Upgrade-compatibility shim forwarding legacy notification dismiss broadcasts to the zxcz
 * receiver.
 */
class AgentActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    expo.modules.zxczagentnotifications.AgentActivityDismissReceiver().onReceive(context, intent)
  }
}
