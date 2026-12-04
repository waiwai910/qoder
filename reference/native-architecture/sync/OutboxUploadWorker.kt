package cn.mypangduner.elder.sync

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import cn.mypangduner.elder.data.identity.IdentityStore
import cn.mypangduner.elder.data.local.CareDatabase
import java.io.IOException
import org.json.JSONObject

class OutboxUploadWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {
    private val dao = CareDatabase.getInstance(appContext).reminderDao()

    /**
     * 凭据用 getter 现取：设备登记发生在 Worker 之外（老人点「邀请家人」、或健康上报），
     * 而 Worker 实例可能比那次登记活得久。取函数保证用的是当下有效的那个值；
     * 没有凭据时仍然照发——服务端的两阶段开关默认允许匿名上报，见 [CareApiClient]。
     */
    private val api = CareApiClient(tokenProvider = { IdentityStore(appContext).apiToken })

    override suspend fun doWork(): Result {
        var shouldRetry = false
        var processed = 0
        while (processed < MAX_EVENTS_PER_RUN) {
            val events = dao.getPendingOutbox(System.currentTimeMillis(), BATCH_SIZE)
            if (events.isEmpty()) break
            for (event in events) {
                val outcome = upload(event.kind, event.occurrenceId, event.requestJson)
                when (outcome) {
                    is UploadOutcome.Sent -> {
                        dao.markOutboxSent(event.eventUuid, System.currentTimeMillis())
                        // 三类任务级命令的 `occurrenceId` 字段存的是 **taskId**
                        // （见 LocalTaskCreator / LocalTaskEditor 构造 outbox 处）。
                        applyCloudVersion(event.kind, event.occurrenceId, outcome.body)
                        Log.i(TAG, "Outbox event uploaded: ${event.eventUuid}")
                    }
                    is UploadOutcome.Conflict -> {
                        dao.markOutboxConflict(event.eventUuid, outcome.reason)
                        Log.w(TAG, "Outbox event needs reconciliation: ${event.eventUuid}")
                    }
                    is UploadOutcome.Retry -> {
                        dao.recordOutboxFailure(
                            eventUuid = event.eventUuid,
                            nextAttemptAtEpochMs = System.currentTimeMillis(),
                            error = outcome.reason,
                        )
                        shouldRetry = true
                    }
                }
                processed++
            }
            if (shouldRetry) break
        }
        return if (shouldRetry) Result.retry() else Result.success()
    }

    /**
     * 把云端返回的权威任务版本号写回本地，供下一次上传做乐观锁。
     *
     * 只在**上传成功之后**调用，而且解析失败就安静跳过：这次上传本身已经生效了，
     * 版本号学不到只是下一次要重新学，不值得让一条已经成功的命令重发一遍。
     *
     * `schedule_versions.version` 不是这个值——那是计划版本，服务端比的是任务版本，
     * 详见 [CloudTaskVersion] 的说明。
     */
    private suspend fun applyCloudVersion(kind: String, taskId: String, responseBody: String) {
        val version = CloudTaskVersion.parse(kind, responseBody) ?: return
        val updated = dao.setCloudVersion(taskId, version)
        if (updated == 1) {
            Log.i(TAG, "Cloud version learned: $taskId -> $version")
        } else {
            // 没更新到行：任务可能已经被「换个人登」清掉了。不是错误，记一笔就够了。
            Log.w(TAG, "Cloud version not applied (task gone?): $taskId")
        }
    }

    private fun upload(kind: String, targetId: String, requestJson: String): UploadOutcome = try {
        // 发出请求前的本机时刻，用来估计"服务端时间 − 设备时间"。
        val sentAtMs = System.currentTimeMillis()
        val response = when (kind) {
            CloudTaskVersion.KIND_TASK_CREATE -> api.postTask(requestJson)
            CloudTaskVersion.KIND_SCHEDULE_REVISION -> api.patchTaskSchedule(targetId, requestJson)
            CloudTaskVersion.KIND_TASK_STATE -> api.patchTaskState(targetId, requestJson)
            else -> api.postOccurrenceEvent(targetId, requestJson)
        }
        when {
            response.statusCode in 200..299 -> {
                // 顺路校时：事件上报是最频繁的一条上行链路，服务端每次都在响应里带
                // `server_time`。以前只在上报设备健康（每 6 小时一次）时记一次，
                // 于是老人改了手机时间之后，中间那几小时的事件时刻全是错的。
                recordServerTime(response.body, sentAtMs)
                UploadOutcome.Sent(response.body)
            }
            response.statusCode == 409 -> UploadOutcome.Conflict(
                "HTTP 409：云端状态版本较新，禁止本地覆盖；等待拉取云端真值。",
            )
            response.statusCode == 404 -> UploadOutcome.Conflict(
                "HTTP 404：云端不存在该提醒实例；等待重新同步任务。",
            )
            // 401/403：凭据不被承认。**必须重试**，而且要先清掉凭据让下一轮重新登记——
            // 否则老人此后所有"已完成""需要帮助"都会永久躺在手机里，家属永远看不到。
            // 这一条是产品最不能出的错：静默丢事件。
            response.statusCode == 401 || response.statusCode == 403 -> {
                IdentityStore(applicationContext).clearCredential()
                UploadOutcome.Retry("HTTP ${response.statusCode}：凭据无效，已清除并等待重新登记")
            }
            // 422：请求本身不合法（最典型的是事件时刻与服务端差太远）。
            // 这类错误**重发一百次结果一样**，所以不重试；但也绝不能悄悄丢掉——
            // 记进 outbox 的错误列，让"我的 → 最近同步"能看到。
            response.statusCode == 422 -> UploadOutcome.Conflict(
                "HTTP 422：云端认为这条上报本身不合法（多次重发也一样），已停止重试。" +
                    "常见原因是设备时间与服务端偏差过大。详情：${response.body}",
            )
            response.statusCode == 408 || response.statusCode == 429 ||
                response.statusCode >= 500 -> UploadOutcome.Retry(
                "HTTP ${response.statusCode}: ${response.body}",
            )
            else -> UploadOutcome.Conflict(
                "HTTP ${response.statusCode}: ${response.body}",
            )
        }
    } catch (error: IOException) {
        UploadOutcome.Retry(error.message ?: error.javaClass.simpleName)
    }

    /**
     * 从响应里取 `server_time` 并记下偏差。
     *
     * 解析失败就安静跳过：这次上报本身已经成功，学不到校时值不值得让一条已生效的命令
     * 重发一遍。偏差的可信范围与保护见 `IdentityStore.serverTimeOffsetMs` 与 `ServerClock`。
     */
    private fun recordServerTime(responseBody: String, sentAtMs: Long) {
        runCatching {
            val serverTime = JSONObject(responseBody).optString("server_time")
            if (serverTime.isEmpty()) return
            val offset = java.time.OffsetDateTime.parse(serverTime).toInstant().toEpochMilli() - sentAtMs
            IdentityStore(applicationContext).saveServerTimeOffset(offset)
        }.onFailure { Log.w(TAG, "记录服务端时间失败", it) }
    }

    private sealed interface UploadOutcome {
        /** 带着响应体，因为成功响应里有要学回来的版本号。 */
        data class Sent(val body: String) : UploadOutcome
        data class Conflict(val reason: String) : UploadOutcome
        data class Retry(val reason: String) : UploadOutcome
    }

    companion object {
        private const val TAG = "PangdunerSync"
        private const val BATCH_SIZE = 20
        private const val MAX_EVENTS_PER_RUN = 100
    }
}
