package com.cartracking.car_widget

import android.content.Context
import android.content.Intent
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.embedding.engine.plugins.activity.ActivityAware
import io.flutter.embedding.engine.plugins.activity.ActivityPluginBinding
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.PluginRegistry

// The app writes the state of the widget (texts in its language): saved and drawn at once,
// also from the isolate of the push notifications. The page asked by a tap on the widget waits
// here until the app takes it.
class CarWidgetPlugin : FlutterPlugin, MethodChannel.MethodCallHandler, ActivityAware, PluginRegistry.NewIntentListener {
    private lateinit var context: Context
    private var channel: MethodChannel? = null
    private var activity: ActivityPluginBinding? = null
    private var route: String? = null

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        context = binding.applicationContext
        channel = MethodChannel(binding.binaryMessenger, "car_tracking/car_widget").also { it.setMethodCallHandler(this) }
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        channel?.setMethodCallHandler(null)
        channel = null
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "update" -> {
                val state = call.arguments as? Map<*, *>
                val editor = context.getSharedPreferences(CarWidgetProvider.PREFERENCES, Context.MODE_PRIVATE).edit().clear()
                if (state != null) {
                    for (key in listOf("name", "status", "detail", "route")) editor.putString(key, state[key] as? String)
                    editor.putBoolean("alarm", state["alarm"] == true)
                }
                editor.apply()
                CarWidgetProvider.updateAll(context)
                result.success(null)
            }
            "takeRoute" -> {
                result.success(route)
                route = null
            }
            else -> result.notImplemented()
        }
    }

    private fun remember(intent: Intent?) {
        intent?.getStringExtra(CarWidgetProvider.ROUTE)?.let {
            route = it
            intent.removeExtra(CarWidgetProvider.ROUTE)
        }
    }

    override fun onNewIntent(intent: Intent): Boolean {
        remember(intent)
        return false
    }

    override fun onAttachedToActivity(binding: ActivityPluginBinding) {
        activity = binding
        binding.addOnNewIntentListener(this)
        remember(binding.activity.intent)
    }

    override fun onDetachedFromActivityForConfigChanges() = onDetachedFromActivity()

    override fun onReattachedToActivityForConfigChanges(binding: ActivityPluginBinding) = onAttachedToActivity(binding)

    override fun onDetachedFromActivity() {
        activity?.removeOnNewIntentListener(this)
        activity = null
    }
}
