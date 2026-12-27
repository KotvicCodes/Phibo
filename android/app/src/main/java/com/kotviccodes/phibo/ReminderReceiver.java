package com.kotviccodes.phibo;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class ReminderReceiver extends BroadcastReceiver {
    private static final String CHANNEL = "reminder";

    @Override
    public void onReceive(Context context, Intent intent) {
        // Only our own alarm has no action. The rest are restarts, updates
        // and clock changes, which just need a new alarm.
        if (intent.getAction() == null && Reminder.get(context) != Reminder.OFF) {
            show(context);
        }

        Reminder.schedule(context);
    }

    /** The text is the same every day, so a lock screen reveals nothing. */
    private static void show(Context context) {
        NotificationManager notifications = context.getSystemService(NotificationManager.class);
        notifications.createNotificationChannel(
                new NotificationChannel(
                        CHANNEL,
                        context.getString(R.string.reminder_channel),
                        NotificationManager.IMPORTANCE_DEFAULT));
        notifications.notify(
                1,
                new Notification.Builder(context, CHANNEL)
                        .setSmallIcon(R.drawable.ic_notification)
                        .setContentTitle(context.getString(R.string.app_name))
                        .setContentText(context.getString(R.string.reminder_text))
                        .setAutoCancel(true)
                        .setContentIntent(
                                PendingIntent.getActivity(
                                        context,
                                        0,
                                        new Intent(context, MainActivity.class),
                                        PendingIntent.FLAG_IMMUTABLE))
                        .build());
    }
}
