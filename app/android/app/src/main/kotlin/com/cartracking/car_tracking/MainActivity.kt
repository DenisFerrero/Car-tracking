package com.cartracking.car_tracking

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
// Two guards of its own: the app confirms its alarm screen within CONFIRM_MS, otherwise (payload
// not valid, notifications not started) the phone locks again; and never longer than MAX_MS.
class MainActivity : FlutterFragmentActivity() {
    private val timeout = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Created again by the system: the intent is the one of an alarm already seen
        if (savedInstanceState == null && isAlarmCall(intent)) showAlarm(CONFIRM_MS)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (isAlarmCall(intent)) showAlarm(CONFIRM_MS)
    }

    override fun onDestroy() {
        timeout.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "car_tracking/alarm").setMethodCallHandler { call, result ->
            when (call.method) {
                "overLockScreen" -> {
                    if (call.arguments == true) showAlarm(MAX_MS) else hideAlarm()
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
    }

    // Not from the recent apps: Android starts the activity again with the intent of the last
    // alarm, long over
    private fun isAlarmCall(intent: Intent?): Boolean =
        intent?.action == "SELECT_NOTIFICATION" &&
            intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0 &&
            intent.getStringExtra("payload")?.startsWith("call:{") == true

    private fun showAlarm(forMs: Long) {
        timeout.removeCallbacksAndMessages(null)
        timeout.postDelayed({ overLockScreen(false) }, forMs)
        overLockScreen(true)
    }

    private fun hideAlarm() {
        timeout.removeCallbacksAndMessages(null)
        overLockScreen(false)
    }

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

    private companion object {
        /** From the notification to the alarm screen of the app, also with the app closed */
        const val CONFIRM_MS = 30_000L

        /** The alarm screen closes by itself after 2 minutes (carAlarmRingTime) */
        const val MAX_MS = 130_000L
    }
}
