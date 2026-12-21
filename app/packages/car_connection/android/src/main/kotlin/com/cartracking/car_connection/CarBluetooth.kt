package com.cartracking.car_connection

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel

// The Bluetooth of the cars: the devices paired with the phone (to link one to a vehicle) and
// the addresses connected now, then every change (ACL_CONNECTED / ACL_DISCONNECTED, delivered
// also in the background). Android 12+ wants "Nearby devices" (BLUETOOTH_CONNECT): without it
// nothing is paired and nothing is connected. The addresses stay on the phone.
@SuppressLint("MissingPermission") // every call is behind allowed()
class CarBluetooth(private val context: Context) : EventChannel.StreamHandler, MethodChannel.MethodCallHandler {
    companion object {
        const val PERMISSION_REQUEST = 4101
    }

    var activity: Activity? = null
    private var pending: MethodChannel.Result? = null
    private var events: EventChannel.EventSink? = null
    private val connected = mutableSetOf<String>()
    private val adapter: BluetoothAdapter? get() = context.getSystemService(BluetoothManager::class.java)?.adapter

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == BluetoothAdapter.ACTION_STATE_CHANGED) {
                if (intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.STATE_OFF) != BluetoothAdapter.STATE_ON) connected.clear()
                return send()
            }
            val device = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
            } else {
                @Suppress("DEPRECATION") intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
            } ?: return
            if (intent.action == BluetoothDevice.ACTION_ACL_CONNECTED) connected.add(device.address) else connected.remove(device.address)
            send()
        }
    }

    private fun allowed(): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
        context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "allowed" -> result.success(allowed())
            "request" -> {
                val current = activity
                if (allowed() || current == null || pending != null) return result.success(allowed())
                pending = result
                current.requestPermissions(arrayOf(Manifest.permission.BLUETOOTH_CONNECT), PERMISSION_REQUEST)
            }
            // Paired devices: address, name, and whether it says it's a car (car audio, hands-free)
            "paired" -> result.success(
                if (!allowed()) emptyList() else try {
                    adapter?.bondedDevices.orEmpty().map { device ->
                        val type = device.bluetoothClass?.deviceClass
                        mapOf(
                            "address" to device.address,
                            "name" to (device.name ?: device.address),
                            "car" to (type == BluetoothClass.Device.AUDIO_VIDEO_CAR_AUDIO || type == BluetoothClass.Device.AUDIO_VIDEO_HANDSFREE),
                        )
                    }
                } catch (error: SecurityException) {
                    emptyList()
                },
            )
            else -> result.notImplemented()
        }
    }

    /** Answer of the system to the request of the permission */
    fun onPermission(requestCode: Int): Boolean {
        if (requestCode != PERMISSION_REQUEST) return false
        pending?.success(allowed())
        pending = null
        // Granted now: the devices connected already
        if (events != null) readConnected()
        return true
    }

    override fun onListen(arguments: Any?, sink: EventChannel.EventSink) {
        if (events == null) {
            val filter = IntentFilter().apply {
                addAction(BluetoothDevice.ACTION_ACL_CONNECTED)
                addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED)
                addAction(BluetoothAdapter.ACTION_STATE_CHANGED)
            }
            // Sent by the Bluetooth of the system
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
            } else {
                context.registerReceiver(receiver, filter)
            }
        }
        events = sink
        readConnected()
    }

    override fun onCancel(arguments: Any?) {
        if (events == null) return
        events = null
        context.unregisterReceiver(receiver)
    }

    /** Devices connected before the listening started: hands-free and audio of the car */
    private fun readConnected() {
        send()
        val bluetooth = adapter
        if (!allowed() || bluetooth == null || !bluetooth.isEnabled) return
        for (profile in listOf(BluetoothProfile.HEADSET, BluetoothProfile.A2DP)) {
            try {
                bluetooth.getProfileProxy(context, object : BluetoothProfile.ServiceListener {
                    override fun onServiceConnected(type: Int, proxy: BluetoothProfile) {
                        try {
                            connected.addAll(proxy.connectedDevices.map { it.address })
                        } catch (error: SecurityException) {
                            // Permission revoked meanwhile
                        }
                        bluetooth.closeProfileProxy(type, proxy)
                        send()
                    }

                    override fun onServiceDisconnected(type: Int) {}
                }, profile)
            } catch (error: SecurityException) {
                // Permission revoked meanwhile
            }
        }
    }

    private fun send() {
        events?.success(connected.toList())
    }
}
