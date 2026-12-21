package com.cartracking.car_connection

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.embedding.engine.plugins.activity.ActivityAware
import io.flutter.embedding.engine.plugins.activity.ActivityPluginBinding
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.PluginRegistry
import java.util.concurrent.Executors

// Android Auto connected to this phone, as CarConnection of androidx.car.app reads it, without
// the library: Android Auto answers on its content provider (column CarConnectionState, 2 =
// projection on a car) and broadcasts every change. Without Android Auto the provider is
// missing: not connected. Nothing is shown on the car: it's only the state. The Bluetooth of
// the cars is in CarBluetooth.
class CarConnectionPlugin : FlutterPlugin, EventChannel.StreamHandler, ActivityAware, PluginRegistry.RequestPermissionsResultListener {
    private companion object {
        val PROVIDER: Uri = Uri.parse("content://androidx.car.app.connection")
        const val STATE = "CarConnectionState"
        const val UPDATED = "androidx.car.app.connection.action.CAR_CONNECTION_UPDATED"
        const val PROJECTION = 2
    }

    private lateinit var context: Context
    private var channel: EventChannel? = null
    private var bluetoothEvents: EventChannel? = null
    private var bluetoothMethods: MethodChannel? = null
    private var bluetooth: CarBluetooth? = null
    private var activity: ActivityPluginBinding? = null
    private var events: EventChannel.EventSink? = null
    private val main = Handler(Looper.getMainLooper())
    // The query reads another app: off the main thread, one at a time
    private val queries = Executors.newSingleThreadExecutor()
    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = query()
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        context = binding.applicationContext
        channel = EventChannel(binding.binaryMessenger, "car_tracking/car_connection").also { it.setStreamHandler(this) }
        val cars = CarBluetooth(context).also { bluetooth = it }
        bluetoothEvents = EventChannel(binding.binaryMessenger, "car_tracking/car_bluetooth/connected").also { it.setStreamHandler(cars) }
        bluetoothMethods = MethodChannel(binding.binaryMessenger, "car_tracking/car_bluetooth").also { it.setMethodCallHandler(cars) }
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        channel?.setStreamHandler(null)
        channel = null
        onCancel(null)
        queries.shutdown()
        bluetoothEvents?.setStreamHandler(null)
        bluetoothMethods?.setMethodCallHandler(null)
        bluetooth?.onCancel(null)
        bluetooth = null
    }

    // The screen of the app, to ask for the permission of the Bluetooth (not in the background
    // service, which has none)
    override fun onAttachedToActivity(binding: ActivityPluginBinding) {
        activity = binding
        binding.addRequestPermissionsResultListener(this)
        bluetooth?.activity = binding.activity
    }

    override fun onDetachedFromActivity() {
        activity?.removeRequestPermissionsResultListener(this)
        activity = null
        bluetooth?.activity = null
    }

    override fun onReattachedToActivityForConfigChanges(binding: ActivityPluginBinding) = onAttachedToActivity(binding)

    override fun onDetachedFromActivityForConfigChanges() = onDetachedFromActivity()

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray): Boolean =
        bluetooth?.onPermission(requestCode) ?: false

    override fun onListen(arguments: Any?, sink: EventChannel.EventSink) {
        if (events == null) {
            // Sent by Android Auto, another app
            val filter = IntentFilter(UPDATED)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
            } else {
                context.registerReceiver(receiver, filter)
            }
        }
        events = sink
        query()
    }

    override fun onCancel(arguments: Any?) {
        if (events == null) return
        events = null
        context.unregisterReceiver(receiver)
    }

    private fun query() {
        if (queries.isShutdown) return
        queries.execute {
            val type = try {
                context.contentResolver.query(PROVIDER, arrayOf(STATE), null, null, null)?.use { cursor ->
                    val column = cursor.getColumnIndex(STATE)
                    if (column >= 0 && cursor.moveToFirst()) cursor.getInt(column) else 0
                } ?: 0
            } catch (error: Exception) {
                // Provider refused or gone (Android Auto updated, uninstalled)
                0
            }
            main.post { events?.success(type == PROJECTION) }
        }
    }
}
