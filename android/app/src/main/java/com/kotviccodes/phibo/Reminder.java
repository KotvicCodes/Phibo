package com.kotviccodes.phibo;

import android.annotation.SuppressLint;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

import java.util.Calendar;

/** The daily reminder: its time, and the alarm for the next one. */
final class Reminder {
    static final int OFF = -1;
    private static final int MINUTES_PER_DAY = 24 * 60;
    private static final String MINUTES = "minutes";

    private Reminder() {}

    static int get(Context context) {
        return preferences(context).getInt(MINUTES, OFF);
    }

    // apply() would write up to 100 ms later, and an app that ends before that
    // would forget the reminder.
    @SuppressLint("ApplySharedPref")
    static void set(Context context, int minutes) {
        boolean valid = minutes >= 0 && minutes < MINUTES_PER_DAY;
        preferences(context).edit().putInt(MINUTES, valid ? minutes : OFF).commit();
        schedule(context);
    }

    /** Android drops alarms on restart and update, so this also runs after both. */
    static void schedule(Context context) {
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        PendingIntent intent =
                PendingIntent.getBroadcast(
                        context,
                        0,
                        new Intent(context, ReminderReceiver.class),
                        PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        int minutes = get(context);

        if (minutes == OFF) {
            alarms.cancel(intent);
            return;
        }

        Calendar next = Calendar.getInstance();
        next.set(Calendar.HOUR_OF_DAY, minutes / 60);
        next.set(Calendar.MINUTE, minutes % 60);
        next.set(Calendar.SECOND, 0);
        next.set(Calendar.MILLISECOND, 0);

        if (next.getTimeInMillis() <= System.currentTimeMillis()) {
            next.add(Calendar.DAY_OF_YEAR, 1);
        }

        // A few minutes late is fine, so no exact alarm permission is needed.
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next.getTimeInMillis(), intent);
    }

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("reminder", Context.MODE_PRIVATE);
    }
}
