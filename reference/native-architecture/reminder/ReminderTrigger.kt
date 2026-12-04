package cn.mypangduner.elder.reminder

import android.content.Context
import android.util.Log
import cn.mypangduner.elder.data.identity.IdentityStore
import cn.mypangduner.elder.data.local.CareDatabase
import cn.mypangduner.elder.data.local.OutboxEntity
import cn.mypangduner.elder.data.local.PersistOutcome
import cn.mypangduner.elder.data.local.ReminderEventEntity
import cn.mypangduner.elder.sync.CareSyncScheduler
import org.json.JSONObject
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.util.UUID

/**
 * "到点触发"这条状态转换的唯一实现。
 *
 * 闹钟广播（[ReminderAlarmReceiver]）和兜底扫描（[ReminderMissedScanWorker]）
 * 必须走**完全相同**的转换路径。两条路径各写一遍是这类系统最典型的漂移来源——最后总
 * 有一条悄悄少了 outbox、少了通知，或者少推进了 `state_version`，而这种偏差只在离线
 * 验收时才暴露，且极难归因。
 */
object ReminderTrigger {

    /** 闹钟正常送达。写进事件的 `actor_id`，事后可区分是准点触发还是兜底捞回来的。 */
    const val SOURCE_ALARM = "alarm-manager"

    /** WorkManager 兜底送达（闹钟被系统丢弃、或 doze 中被压制）。 */
    const val SOURCE_BACKSTOP = "alarm-backstop"

    private const val TAG = "PangdunerReminder"
    private val TRIGGERABLE_STATES = setOf("scheduled", "snoozed")

    suspend fun trigger(
        context: Context,
        occurrenceId: String,
        source: String,
        alertUser: Boolean = true,
    ): TriggerOutcome {
        val dao = CareDatabase.getInstance(context).reminderDao()
        val details = dao.getReminderDetails(occurrenceId)
            ?: return TriggerOutcome.NotFound.also {
                Log.e(TAG, "Trigger ignored, occurrence not found: $occurrenceId source=$source")
            }
        val current = details.occurrence
        if (current.state !in TRIGGERABLE_STATES) {
            return TriggerOutcome.NotTriggerable(current.state).also {
                Log.w(TAG, "Trigger ignored in state=${current.state}: $occurrenceId source=$source")
            }
        }

        val now = DeviceClock.nowMs()
        val identity = IdentityStore(context)
        val deviceId = identity.deviceUid
        val eventUuid = UUID.randomUUID().toString()
        val nextVersion = current.stateVersion + 1
        // 超时闹钟按**设备钟**算：老人手机上"30 分钟后"就是 30 分钟后。
        // 很久以前漏掉的提醒由兜底静默转成异常，不应在半夜突然播报。给它一个很短的
        // triggered 窗口，让既有超时状态机继续负责生成 missed 与亲属端工单。
        val timeoutAt = if (alertUser) {
            now + details.timeoutMinutes * 60_000L
        } else {
            now + STALE_TIMEOUT_DELAY_MS
        }
        // 上报的时刻则要按服务端校正（见 ServerClock）：设备钟被改过时，
        // 服务端会用它判断事件是否落在合理窗口内、并据此算"稍后提醒"的截止时刻。
        val occurredAt = ServerClock.nowIso(now, identity.serverTimeOffsetMs)
        val request = JSONObject()
            .put("event_uuid", eventUuid)
            .put("event_type", "triggered")
            .put("expected_state_version", current.stateVersion)
            .put("actor_type", "system")
            .put("actor_id", source)
            .put("device_id", deviceId)
            .put("occurred_at", occurredAt)
            .put("payload", JSONObject())
            .toString()

        val outcome = dao.persistTransition(
            expectedState = current.state,
            expectedVersion = current.stateVersion,
            occurrence = current.copy(
                state = "triggered",
                stateVersion = nextVersion,
                timeoutAtEpochMs = timeoutAt,
                updatedAtEpochMs = now,
            ),
            event = ReminderEventEntity(
                eventUuid = eventUuid,
                occurrenceId = occurrenceId,
                eventType = "triggered",
                fromState = current.state,
                toState = "triggered",
                resultingStateVersion = nextVersion,
                actorType = "system",
                actorId = source,
                deviceId = deviceId,
                occurredAtEpochMs = now,
                payloadJson = "{}",
            ),
            outbox = if (current.localOnly) null else OutboxEntity(
                eventUuid = eventUuid,
                occurrenceId = occurrenceId,
                requestJson = request,
                status = "pending",
                attemptCount = 0,
                nextAttemptAtEpochMs = now,
                lastError = null,
                createdAtEpochMs = now,
                sentAtEpochMs = null,
            ),
        )
        if (outcome == PersistOutcome.LOST_RACE) {
            // 该实例已被另一条转换推进（例如老人刚点了"稍后"）。按设计放弃，既不播报
            // 也不发通知——否则会盖掉更新的执行结果。
            return TriggerOutcome.Superseded.also {
                Log.i(TAG, "Trigger superseded by a newer transition: $occurrenceId source=$source")
            }
        }

        ReminderStateNotifier.notifyChanged(context)
        if (!current.localOnly) CareSyncScheduler.enqueueOutbox(context)
        Log.i(TAG, "Trigger persisted: $occurrenceId version=$nextVersion source=$source")

        // 超时闹钟排不上不能影响"到点已播报"这个已经成立的事实。
        runCatching { ReminderTimeoutScheduler(context).schedule(occurrenceId, timeoutAt) }
            .onFailure { Log.e(TAG, "Failed to arm timeout alarm for $occurrenceId", it) }

        if (alertUser) {
            ReminderNotifications.showTriggered(context, occurrenceId)
            ReminderSpeechService.start(
                context = context,
                occurrenceId = occurrenceId,
                title = details.title,
                taskType = details.taskType,
                instructions = details.instructions,
            )
        } else {
            Log.w(TAG, "Stale reminder advanced silently: $occurrenceId source=$source")
        }
        return TriggerOutcome.Triggered
    }

    private const val STALE_TIMEOUT_DELAY_MS = 1_000L
}

sealed interface TriggerOutcome {
    /** 已推进到 `triggered` 并完成播报。 */
    data object Triggered : TriggerOutcome

    /** 已被更新的转换覆盖（老人抢在闹钟前操作了）。按设计放弃，不是错误。 */
    data object Superseded : TriggerOutcome

    /** 实例状态不允许触发。 */
    data class NotTriggerable(val state: String) : TriggerOutcome

    /** 库里没有这条实例。 */
    data object NotFound : TriggerOutcome
}
