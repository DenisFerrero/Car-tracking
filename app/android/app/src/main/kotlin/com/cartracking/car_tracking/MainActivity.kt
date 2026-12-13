package com.cartracking.car_tracking

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

// FragmentActivity: the prompt of the system for the lock of the app (local_auth) is a fragment.
//
// Car alarm of the owner: its notification starts this activity full screen, like a call
// (flutter_local_notifications, payload "call:..."). Only then the activity shows over the lock
// screen and turns the screen on; the app gives it back when the alarm screen closes
// (channel car_tracking/alarm), so the rest of the app never shows without unlocking the phone.
class MainActivity : FlutterFragmentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (isAlarmCall(intent)) overLockScreen(true)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (isAlarmCall(intent)) overLockScreen(true)
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "car_tracking/alarm").setMethodCallHandler { call, result ->
            when (call.method) {
                "overLockScreen" -> {
                    overLockScreen(call.arguments == true)
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun isAlarmCall(intent: Intent?): Boolean =
        intent?.action == "SELECT_NOTIFICATION" && intent.getStringExtra("payload")?.startsWith("call:") == true

    private fun overLockScreen(on: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(on)
            setTurnScreenOn(on)
        } else {
            @Suppress("DEPRECATION")
            val flags = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            if (on) window.addFlags(flags) else window.clearFlags(flags)
        }
    }
}
