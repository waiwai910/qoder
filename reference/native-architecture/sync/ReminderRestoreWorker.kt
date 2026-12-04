package cn.mypangduner.elder.sync

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import cn.mypangduner.elder.reminder.PendingAlarmRestorer

/**
 * 承载开机/升级/时间变化后的闹钟恢复。
 *
 * 从 `ReminderRestoreReceiver` 的 `goAsync()` 预算里搬出来：恢复要冷启动打开
 * Room、读最多 31 天 × 10 条实例、武装几百个闹钟，慢闪存上很容易超过广播的
 * 约 10 秒上限。WorkManager 没有这个限制，失败还能退避重试。
 */
class ReminderRestoreWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        val reason = inputData.getString(KEY_REASON)
        val outcome = runCatching { PendingAlarmRestorer(applicationContext).scheduleUpcoming() }
        outcome
            .onSuccess { result ->
                Log.i(
                    TAG,
                    "Restore done reason=$reason scheduled=${result.scheduledCount} " +
                        "degraded=${result.degradedCount} triggered=${result.restoredTriggeredCount} " +
                        "failed=${result.failedCount} exactPermissionRequired=${result.exactPermissionRequired}",
                )
            }
            .onFailure { Log.e(TAG, "Restore failed reason=$reason", it) }

        // 恢复之后顺手推一次积压的事件，让重启前没传上去的尽快上行。
        CareSyncScheduler.enqueueOutbox(applicationContext)

        return if (outcome.isSuccess) Result.success() else Result.retry()
    }

    companion object {
        private const val TAG = "PangdunerReminder"
        private const val UNIQUE_WORK_NAME = "care-reminder-restore"
        private const val KEY_REASON = "reason"

        fun enqueue(context: Context, reason: String?) {
            val request = OneTimeWorkRequestBuilder<ReminderRestoreWorker>()
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setInputData(workDataOf(KEY_REASON to reason))
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                UNIQUE_WORK_NAME,
                // REPLACE：TIME_SET 与 TIMEZONE_CHANGED 常成对到达，后一次应接管；
                // 中途取消也安全，恢复本身是幂等的。
                ExistingWorkPolicy.REPLACE,
                request,
            )
        }
    }
}
