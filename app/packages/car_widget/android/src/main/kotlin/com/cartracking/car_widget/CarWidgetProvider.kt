package com.cartracking.car_widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews

// Widget of the home screen: the state written by the app (CarWidgetPlugin, saved in its
// preferences), drawn as it is. A tap opens the app on the page of the car.
class CarWidgetProvider : AppWidgetProvider() {
    companion object {
        const val PREFERENCES = "car_widget"
        const val ROUTE = "car_widget_route"
        private const val ALARM_COLOR = 0xFFFF5252.toInt()
        private const val STATUS_COLOR = 0xFFFFB300.toInt()

        /** Every widget placed on the home screen, drawn again */
        fun updateAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, CarWidgetProvider::class.java))
            for (id in ids) manager.updateAppWidget(id, views(context))
        }

        private fun views(context: Context): RemoteViews {
            val state = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
            val views = RemoteViews(context.packageName, R.layout.car_widget)
            val name = state.getString("name", null)
            views.setTextViewText(R.id.car_widget_name, name ?: context.getString(R.string.car_widget_empty))
            views.setTextViewText(R.id.car_widget_status, state.getString("status", "") ?: "")
            views.setTextViewText(R.id.car_widget_detail, state.getString("detail", "") ?: "")
            val alarm = state.getBoolean("alarm", false)
            views.setTextColor(R.id.car_widget_status, if (alarm) ALARM_COLOR else STATUS_COLOR)
            views.setViewVisibility(R.id.car_widget_status, if (name == null) View.GONE else View.VISIBLE)
            views.setViewVisibility(R.id.car_widget_detail, if (name == null) View.GONE else View.VISIBLE)
            // The app, on the page of the car
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            if (launch != null) {
                launch.flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                state.getString("route", null)?.let { launch.putExtra(ROUTE, it) }
                val pending = PendingIntent.getActivity(context, 0, launch,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                views.setOnClickPendingIntent(R.id.car_widget_root, pending)
            }
            return views
        }
    }

    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        for (id in ids) manager.updateAppWidget(id, views(context))
    }
}
