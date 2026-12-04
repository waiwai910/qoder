package cn.mypangduner.elder.reminder

import android.content.Context
import android.util.Log
import cn.mypangduner.elder.data.local.CareDatabase
import java.util.concurrent.TimeUnit

/**
 * 从 Room 重建未来的闹钟。开机、应用升级、系统时间/时区变化、精确闹钟权限
 * 重新授予后都会走这里，必须幂等。
 *
 * 武装顺序按紧迫性分两段：先 24 小时窗口，再完整 31 天视界。这样即使进程在
 * 中途被杀（MIUI 上很常见），最近的提醒也已经就位。同一条实例重复武装是安全的
 * ——PendingIntent 用稳定的 requestCode 加 FLAG_UPDATE_CURRENT，只是覆盖。
 */
class PendingAlarmRestorer(context: Context) {
    private val appContext = context.applicationContext
    private val scheduler = ReminderAlarmScheduler(appContext)
    private val dao = CareDatabase.getInstance(appContext).reminderDao()

    suspend fun scheduleUpcoming(): RestoreResult {
        val now = DeviceClock.nowMs()
        var armedCount = 0
        var degradedCount = 0
        var failedCount = 0

        // (a) 紧急窗口：未来 24 小时内到期的先武装。
        armedCount += armWindow(now, now + URGENT_WINDOW_MS, now) { degradedCount++ }
        // (b) 剩余视界：从紧急窗口右端接续到 31 天。两段必须不重叠，否则落在
        //     紧急窗内的实例会被武装两次，`scheduledCount` 随之虚高——真机实测
        //     90 条实例曾报成 93。这个数字直接进"重启后恢复率"的分子，虚报会
        //     掩盖真实的恢复缺口。`BETWEEN` 两端闭合，故左端 +1ms。
        armedCount += armWindow(now + URGENT_WINDOW_MS + 1, now + FULL_HORIZON_MS, now) { degradedCount++ }

        // (c) 已触发但未确认的实例：重排超时闹钟，并把通知补回来。
        val triggered = dao.getTriggeredOccurrences()
        val timeoutScheduler = ReminderTimeoutScheduler(appContext)
        triggered.forEach { occurrence ->
            // 单条失败不能拖垮整轮恢复：权限被收回时 setExact* 会抛，调度器内部
            // 已按阶梯降级，这里再兜一层防止其它意外。
            runCatching {
                timeoutScheduler.schedule(
                    occurrence.occurrenceId,
                    maxOf(occurrence.timeoutAtEpochMs, now + MIN_RESTORE_DELAY_MS),
                    now,
                )
            }.onFailure { failedCount++ }
            runCatching { ReminderNotifications.showTriggered(appContext, occurrence.occurrenceId) }
                .onFailure { Log.e(TAG, "Failed to restore notification ${occurrence.occurrenceId}", it) }
        }

        return RestoreResult(
            exactPermissionRequired = !scheduler.canScheduleExactAlarms(),
            scheduledCount = armedCount,
            restoredTriggeredCount = triggered.size,
            failedCount = failedCount,
            degradedCount = degradedCount,
        )
    }

    private suspend fun armWindow(
        fromMs: Long,
        toMs: Long,
        now: Long,
        onDegraded: () -> Unit,
    ): Int {
        val pending = dao.getPendingOccurrencesWithImportance(fromMs, toMs)
        var armed = 0
        pending.forEach { row ->
            // 单条失败不能拖垮整轮恢复。权限被收回时不再早退，而是由调度器降级为
            // 不精确闹钟（见 ReminderAlarmLadder）——降级成功也算武装成功，
            // 否则"重启后恢复率"会把能响的提醒统计成没恢复。
            runCatching { scheduler.schedule(row.occurrence, important = row.isImportant, nowMs = now) }
                .onFailure { Log.e(TAG, "Failed to arm ${row.occurrence.occurrenceId}", it) }
                .onSuccess { result ->
                    armed++
                    if (result is AlarmScheduleResult.InexactFallback) onDegraded()
                }
        }
        return armed
    }

    companion object {
        private const val TAG = "PangdunerReminder"
        private const val MIN_RESTORE_DELAY_MS = 1_000L
        private val URGENT_WINDOW_MS = TimeUnit.HOURS.toMillis(24)
        internal val FULL_HORIZON_MS = TimeUnit.DAYS.toMillis(31)
    }
}

data class RestoreResult(
    val exactPermissionRequired: Boolean,
    val scheduledCount: Int,
    val restoredTriggeredCount: Int = 0,
    val failedCount: Int = 0,
    /**
     * 其中有多少条是降级成不精确闹钟武装的。
     *
     * 单列出来是因为它会失真"重启后恢复率"：降级的提醒确实会响，但可能晚几分钟，
     * 把两类混在一个分子里，就看不出精确能力是不是正在整体退化。
     */
    val degradedCount: Int = 0,
)
