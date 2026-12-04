package cn.mypangduner.elder.reminder

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import cn.mypangduner.elder.data.local.ReminderOccurrenceEntity

class ReminderAlarmScheduler(private val context: Context) {
    private val alarmManager = context.getSystemService(AlarmManager::class.java)

    fun canScheduleExactAlarms(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager.canScheduleExactAlarms()

    /**
     * 按 [ReminderAlarmLadder] 选模式武装。
     *
     * 这里**永远不会因为权限不足而放弃武装**——权限被收回时降级为不精确闹钟，
     * 而不是静默不响。真正的失败（`SecurityException` 一类的竞态）由调用方兜。
     *
     * ## 兜底不再在这里挂
     *
     * 这里曾经为**每条**实例再挂一个 WorkManager 一次性任务当兜底。真机上那套做法把
     * 系统作业配额吃光（301 条 vs 配额 75），连带让"上传求助"永远排不上期——详见
     * [ReminderMissedScanWorker] 的类注释。现在兜底统一由那个定期扫描任务负责，
     * 由 `CareSyncScheduler.ensureMissedScan` 在 App 启动时注册一次。
     *
     * @param important 重要任务用更窄的时间窗和更早的 doze 穿透阈值。
     * @param nowMs 注入时钟，便于单测与时钟偏移场景。
     */
    fun schedule(
        occurrence: ReminderOccurrenceEntity,
        important: Boolean = true,
        nowMs: Long = DeviceClock.nowMs(),
    ): AlarmScheduleResult {
        val triggerAt = occurrence.nextTriggerAtEpochMs
        val mode = ReminderAlarmLadder.choose(
            canScheduleExact = canScheduleExactAlarms(),
            msUntilTrigger = triggerAt - nowMs,
            important = important,
        )
        val operation = pendingIntent(occurrence.occurrenceId)
        cancelLegacyPendingIntent(occurrence.occurrenceId)
        AlarmArmer.arm(alarmManager, mode, triggerAt, ReminderAlarmLadder.windowMs(important), operation)
        return if (mode == AlarmMode.EXACT) {
            AlarmScheduleResult.Scheduled
        } else {
            AlarmScheduleResult.InexactFallback(mode)
        }
    }

    fun cancel(occurrenceId: String) {
        alarmManager.cancel(pendingIntent(occurrenceId))
        cancelLegacyPendingIntent(occurrenceId)
    }

    private fun pendingIntent(occurrenceId: String): PendingIntent {
        val intent = ReminderPendingIntentIdentity.apply(
            Intent(context, ReminderAlarmReceiver::class.java).apply {
                action = ReminderAlarmReceiver.ACTION_TRIGGER_REMINDER
                putExtra(ReminderAlarmReceiver.EXTRA_OCCURRENCE_ID, occurrenceId)
            },
            "alarm",
            occurrenceId,
        )
        return PendingIntent.getBroadcast(
            context,
            stableRequestCode(occurrenceId),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun stableRequestCode(id: String): Int = id.hashCode() and Int.MAX_VALUE

    /** 清掉升级前只靠 hashCode 区分的旧闹钟，避免升级后同一实例响两次。 */
    private fun cancelLegacyPendingIntent(occurrenceId: String) {
        val legacy = PendingIntent.getBroadcast(
            context,
            stableRequestCode(occurrenceId),
            Intent(context, ReminderAlarmReceiver::class.java).apply {
                action = ReminderAlarmReceiver.ACTION_TRIGGER_REMINDER
                putExtra(ReminderAlarmReceiver.EXTRA_OCCURRENCE_ID, occurrenceId)
            },
            PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
        ) ?: return
        alarmManager.cancel(legacy)
        legacy.cancel()
    }
}
