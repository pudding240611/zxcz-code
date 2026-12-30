package expo.modules.t3agentnotifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Upgrade-compatibility shim forwarding legacy notification expiry broadcasts to the zxcz
 * receiver.
 */
class AgentActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    expo.modules.zxczagentnotifications.AgentActivityExpiryReceiver().onReceive(context, intent)
  }
}
