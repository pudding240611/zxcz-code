package expo.modules.t3widgetexpiry

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Upgrade-compatibility shim forwarding legacy scheduled widget expiry alarms to the zxcz
 * receiver.
 */
class WidgetExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    expo.modules.zxczwidgetexpiry.WidgetExpiryReceiver().onReceive(context, intent)
  }
}
