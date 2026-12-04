package cn.mypangduner.elder.data.local

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import androidx.room.Embedded
import kotlinx.coroutines.flow.Flow

/**
 * 「还算数」的任务 = 至少有一个还没结束的计划版本。
 *
 * 每日上限不能只数 `is_active = 1`：`连续 7 天` 这种带结束日期的提醒，到期后行
 * 还在、`is_active` 也还是 1（没有任何代码会去翻它），于是它会**永远占着**上限。
 * 表现是老人吃了几个疗程的药之后，明明只剩一两条有效提醒，却被告知
 * 「每天最多设置 12 项提醒」——一个自己怎么都绕不出来的死局。
 *
 * 用 EXISTS 找「未结束的版本」而不是只看最新版本：改过时间的任务会留下一条
 * 已关闭的旧版本 + 一条开放的版本；只看最新版本要额外写 MAX(version) 子查询，
 * 且版本并列时结果不确定。EXISTS 两种情形都对。
 *
 * `effective_to` 存的是 ISO 日期字符串，与 `date('now','localtime')` 同格式，
 * 字典序即时间序。**必须带 `localtime`**：`date('now')` 是 UTC，在东八区凌晨
 * 0 点到 8 点之间会算成前一天，上限就会早一天松绑。
 */
private const val LIVE_TASK_FILTER =
    "FROM care_tasks t WHERE t.elder_id = :elderId AND t.is_active = 1 " +
        "AND EXISTS (SELECT 1 FROM schedule_versions s WHERE s.task_id = t.task_id " +
        "AND (s.effective_to IS NULL OR s.effective_to >= date('now','localtime')))"

@Dao
abstract class ReminderDao {
    @Insert(onConflict = OnConflictStrategy.ABORT)
    abstract suspend fun insertTask(task: CareTaskEntity)

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    abstract suspend fun insertTaskIfAbsent(task: CareTaskEntity): Long

    @Insert(onConflict = OnConflictStrategy.ABORT)
    abstract suspend fun insertSchedule(schedule: ScheduleVersionEntity)

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    abstract suspend fun insertScheduleIfAbsent(schedule: ScheduleVersionEntity): Long

    @Insert(onConflict = OnConflictStrategy.ABORT)
    abstract suspend fun insertOccurrence(occurrence: ReminderOccurrenceEntity)

    /**
     * 把一批 (重新) 物化出来的实例写进库：**没有的插入，已有的保持原样**。
     *
     * 为什么"已有的保持原样"在这里是对的：实例 id 是**确定性**的
     * （`uuid3(taskId, 触发时刻)`，端云必须一致，见 `LocalTaskCreator.occurrenceId`），
     * 所以同 id 就意味着"同一条提醒的同一个时刻"。已有的那一行可能已经
     * `completed` / `help_requested`（老人处理过了）或 `triggered`（正在响），
     * 拿一份新物化的数据盖掉它，就是**把老人确认过的事改回"待确认"**。
     *
     * **但"已有的保持原样"不能当作唯一手段**：`replaceTaskSchedule` 会先取消旧的
     * pending 行、再插入新的，两条语句落在同一个时刻时新行会被自己刚取消的那行挡掉，
     * 表现是「改成连着 7 天之后那 7 天一条都不响」。那里由
     * [replaceTaskSchedule] 自己先调 [reviveCancelledOccurrences] 把要复用的时刻挖出来，
     * 不靠改这条语句的冲突策略——那样会连 `completed` 一起盖掉（实测踩过）。
     */
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    abstract suspend fun insertOccurrences(occurrences: List<ReminderOccurrenceEntity>)

    /**
     * 把**被取消掉的**这些实例恢复成待提醒，供重新物化时复用同一时刻。
     *
     * 只动 `cancelled`：`completed` / `help_requested` / `missed` / `triggered` /
     * `scheduled` / `snoozed` 一律不碰——「终态不能重新打开」是产品地基。
     *
     * `state_version` 复位成 1，与云端重新物化同一时刻时写的初始版本一致。
     * 服务端 `state_version` 是乐观锁版本，"重新物化"就是重新开始计数；不复位的话
     * 下一条事件带着新版本号去比旧版本必然 409，而 409 在 outbox 里是终态。
     *
     * `snooze_count` 一并归零，否则 `CHECK (snooze_count BETWEEN 0 AND 3)` 在
     * 已被推迟过 3 次的实例上会直接违反约束。
     */
    @Query(
        "UPDATE reminder_occurrences SET state = 'scheduled', state_version = 1, " +
            "snooze_count = 0, next_trigger_at_epoch_ms = scheduled_at_epoch_ms, " +
            "updated_at_epoch_ms = :nowEpochMs " +
            "WHERE occurrence_id IN (:occurrenceIds) AND state = 'cancelled'",
    )
    abstract suspend fun reviveCancelledOccurrences(
        occurrenceIds: List<String>,
        nowEpochMs: Long,
    ): Int

    @Query("SELECT * FROM reminder_occurrences WHERE occurrence_id = :occurrenceId")
    abstract suspend fun getOccurrence(occurrenceId: String): ReminderOccurrenceEntity?

    @Query(
        "SELECT o.*, t.title AS task_title, t.task_type AS task_kind, " +
            "t.instructions AS task_instructions, t.importance AS importance, " +
            "s.timeout_minutes AS timeout_minutes " +
            "FROM reminder_occurrences o " +
            "JOIN care_tasks t ON t.task_id = o.task_id " +
            "JOIN schedule_versions s ON s.schedule_id = o.schedule_id " +
            "WHERE o.occurrence_id = :occurrenceId",
    )
    abstract suspend fun getReminderDetails(occurrenceId: String): ReminderDetails?

    @Query(
        "SELECT * FROM reminder_occurrences " +
            "WHERE next_trigger_at_epoch_ms BETWEEN :fromEpochMs AND :toEpochMs " +
            "AND state IN ('scheduled', 'snoozed') ORDER BY next_trigger_at_epoch_ms",
    )
    abstract suspend fun getPendingOccurrences(
        fromEpochMs: Long,
        toEpochMs: Long,
    ): List<ReminderOccurrenceEntity>

    /**
     * 「到点了、却还停在待提醒」的实例——兜底扫描的输入。
     *
     * 与 [getPendingOccurrences] 的区别是它**不设右端**（`<= toEpochMs` 传的是"现在减容差"），
     * 也就是"本该已经响过、但状态还没被推进"的那些。正常路径下这个查询应该永远返回空：
     * `AlarmManager` 的闹钟会在到点时把它们推进成 `triggered`。非空就意味着**闹钟被系统丢了**
     * ——真机上发生过（见 `ReminderMissedScanWorker` 的说明）。
     *
     * `local_only` 不过滤：调试提醒同样需要兜底，而且它们本来就只活在这台手机上。
     */
    @Query(
        "SELECT * FROM reminder_occurrences " +
            "WHERE state IN ('scheduled', 'snoozed') " +
            "AND next_trigger_at_epoch_ms >= :fromEpochMs " +
            "AND next_trigger_at_epoch_ms <= :toEpochMs " +
            "ORDER BY next_trigger_at_epoch_ms",
    )
    abstract suspend fun getOverduePendingOccurrences(
        fromEpochMs: Long,
        toEpochMs: Long,
    ): List<ReminderOccurrenceEntity>

    /**
     * 与 [getPendingOccurrences] 同一批行，但带上任务的重要性。
     *
     * 武装闹钟需要知道重要性来决定降级时间窗的宽窄（见 `ReminderAlarmLadder`），
     * 而这个信息在 `care_tasks` 上。用 join 一次取回，避免在恢复循环里对每条实例
     * 各查一次任务（31 天视界下是几百次查询）。
     */
    @Query(
        "SELECT o.*, t.importance AS importance FROM reminder_occurrences o " +
            "JOIN care_tasks t ON t.task_id = o.task_id " +
            "WHERE o.next_trigger_at_epoch_ms BETWEEN :fromEpochMs AND :toEpochMs " +
            "AND o.state IN ('scheduled', 'snoozed') ORDER BY o.next_trigger_at_epoch_ms",
    )
    abstract suspend fun getPendingOccurrencesWithImportance(
        fromEpochMs: Long,
        toEpochMs: Long,
    ): List<PendingOccurrence>

    @Query("SELECT * FROM reminder_occurrences WHERE state = 'triggered'")
    abstract suspend fun getTriggeredOccurrences(): List<ReminderOccurrenceEntity>

    @Query(
        "SELECT * FROM reminder_occurrences WHERE elder_id = :elderId " +
            "ORDER BY scheduled_at_epoch_ms DESC",
    )
    abstract fun observeOccurrences(elderId: Long): Flow<List<ReminderOccurrenceEntity>>

    @Query(
        "SELECT o.*, t.title AS task_title, t.task_type AS task_kind, " +
            "t.instructions AS task_instructions, t.importance AS importance, " +
            "s.timeout_minutes AS timeout_minutes " +
            "FROM reminder_occurrences o JOIN care_tasks t ON t.task_id = o.task_id " +
            "JOIN schedule_versions s ON s.schedule_id = o.schedule_id " +
            "WHERE o.elder_id = :elderId AND o.scheduled_at_epoch_ms BETWEEN :fromEpochMs AND :toEpochMs " +
            "ORDER BY o.scheduled_at_epoch_ms",
    )
    abstract suspend fun getReminderDetailsForPeriod(elderId: Long, fromEpochMs: Long, toEpochMs: Long): List<ReminderDetails>

    @Query(
        "UPDATE reminder_occurrences SET state = :newState, state_version = :newVersion, " +
            "snooze_count = :snoozeCount, next_trigger_at_epoch_ms = :nextTriggerAtEpochMs, " +
            "updated_at_epoch_ms = :updatedAtEpochMs " +
            "WHERE occurrence_id = :occurrenceId AND state_version = :expectedVersion " +
            "AND state = :expectedState",
    )
    protected abstract suspend fun updateOccurrenceForTransition(
        occurrenceId: String,
        expectedState: String,
        expectedVersion: Int,
        newState: String,
        newVersion: Int,
        snoozeCount: Int,
        nextTriggerAtEpochMs: Long,
        updatedAtEpochMs: Long,
    ): Int

    @Insert(onConflict = OnConflictStrategy.ABORT)
    protected abstract suspend fun insertEvent(event: ReminderEventEntity)

    /**
     * 队列里的全部行（含已发送与冲突），供回归测试核对"清队列时留了什么"。
     *
     * 业务代码不用它：真正要发的是 [getPendingOutbox]（带时间与条数限制）。
     * 单独开一个"看全部"的口子，是因为"该留的被删了"这类错只有在全量视图里才看得出来。
     */
    @Query("SELECT * FROM outbox ORDER BY created_at_epoch_ms")
    abstract suspend fun allOutbox(): List<OutboxEntity>

    /** 某实例的事件流水，供回归测试核对清库范围。 */
    @Query("SELECT * FROM reminder_events WHERE occurrence_id = :occurrenceId ORDER BY occurred_at_epoch_ms")
    abstract suspend fun eventsOfOccurrence(occurrenceId: String): List<ReminderEventEntity>

    /**
     * 往队列里塞一行。**只给回归测试用**。
     *
     * 业务代码一律通过 [persistTransition] / `insertLocalTaskPlan` 这类"顺带写队列"的
     * 事务方法写它——直接写会让"状态变化与上行命令成对出现"这条不变量失效。
     */
    @Insert(onConflict = OnConflictStrategy.ABORT)
    abstract suspend fun insertOutboxForTest(outbox: OutboxEntity)

    @Insert(onConflict = OnConflictStrategy.ABORT)
    protected abstract suspend fun insertOutbox(outbox: OutboxEntity)

    @Transaction
    open suspend fun persistTransition(
        expectedState: String,
        expectedVersion: Int,
        occurrence: ReminderOccurrenceEntity,
        event: ReminderEventEntity,
        outbox: OutboxEntity?,
    ): PersistOutcome {
        // 以下几条是真正的编程不变量：违反了说明调用方组装错了事件，应当抛出。
        check(event.occurrenceId == occurrence.occurrenceId)
        if (outbox != null) {
            check(event.eventUuid == outbox.eventUuid)
            check(outbox.occurrenceId == occurrence.occurrenceId)
        }
        check(occurrence.stateVersion == expectedVersion + 1)
        check(event.resultingStateVersion == occurrence.stateVersion)
        // 丢失竞态是预期情况（老人点"已完成"的同一刻超时闹钟到达、重复投递的闹钟），
        // 不是不变量违反。返回 LOST_RACE 让调用方静默放弃，而不是崩掉进程。
        val applied = updateOccurrenceForTransition(
            occurrenceId = occurrence.occurrenceId,
            expectedState = expectedState,
            expectedVersion = expectedVersion,
            newState = occurrence.state,
            newVersion = occurrence.stateVersion,
            snoozeCount = occurrence.snoozeCount,
            nextTriggerAtEpochMs = occurrence.nextTriggerAtEpochMs,
            updatedAtEpochMs = occurrence.updatedAtEpochMs,
        ) == 1
        if (!applied) return PersistOutcome.LOST_RACE
        insertEvent(event)
        if (outbox != null) insertOutbox(outbox)
        return PersistOutcome.APPLIED
    }

    @Query(
        "SELECT * FROM outbox WHERE status = 'pending' " +
            "AND next_attempt_at_epoch_ms <= :nowEpochMs " +
            "ORDER BY created_at_epoch_ms LIMIT :limit",
    )
    abstract suspend fun getPendingOutbox(nowEpochMs: Long, limit: Int): List<OutboxEntity>

    @Query(
        "UPDATE outbox SET status = 'sent', sent_at_epoch_ms = :sentAtEpochMs, " +
            "last_error = NULL WHERE event_uuid = :eventUuid AND status != 'sent'",
    )
    abstract suspend fun markOutboxSent(eventUuid: String, sentAtEpochMs: Long): Int

    @Query(
        "UPDATE outbox SET status = 'conflict', attempt_count = attempt_count + 1, " +
            "last_error = :error WHERE event_uuid = :eventUuid AND status != 'sent'",
    )
    abstract suspend fun markOutboxConflict(eventUuid: String, error: String): Int

    @Query(
        "UPDATE outbox SET status = 'pending', attempt_count = attempt_count + 1, " +
            "next_attempt_at_epoch_ms = :nextAttemptAtEpochMs, last_error = :error " +
            "WHERE event_uuid = :eventUuid AND status != 'sent'",
    )
    abstract suspend fun recordOutboxFailure(
        eventUuid: String,
        nextAttemptAtEpochMs: Long,
        error: String,
    ): Int

    @Query("SELECT COUNT(*) $LIVE_TASK_FILTER")
    abstract suspend fun countActiveTasks(elderId: Long): Int

    @Query("SELECT COUNT(*) $LIVE_TASK_FILTER AND t.importance = 'important'")
    abstract suspend fun countImportantActiveTasks(elderId: Long): Int

    /**
     * 今日各状态的条数，供设备健康上报用。
     *
     * `local_only = 0` 是硬护栏：调试行（`DebugReminderFactory` 造的 `debug-` 任务）
     * 不该出现在家属看到的"今天有几项提醒"里。这个条件在所有对外可见的查询里都要有。
     */
    @Query(
        "SELECT state AS state, COUNT(*) AS occurrence_count FROM reminder_occurrences " +
            "WHERE elder_id = :elderId AND local_only = 0 " +
            "AND scheduled_at_epoch_ms BETWEEN :fromEpochMs AND :toEpochMs GROUP BY state",
    )
    abstract suspend fun countOccurrencesByState(
        elderId: Long,
        fromEpochMs: Long,
        toEpochMs: Long,
    ): List<OccurrenceStateCount>

    @Query("UPDATE care_tasks SET elder_id = :to WHERE elder_id = :from")
    protected abstract suspend fun reassignTasks(from: Long, to: Long): Int

    @Query("UPDATE reminder_occurrences SET elder_id = :to WHERE elder_id = :from")
    protected abstract suspend fun reassignOccurrences(from: Long, to: Long): Int

    /**
     * 把本机所有提醒行从 [from] 号老人改挂到 [to] 号老人。
     *
     * 场景：端侧原先只能硬编码 `elder_id = 1`（见 `IdentityStore.elderId` 的注释），
     * 而云端档案是按用户名建的，真实 id 未必是 1。等到端侧从云端拿到权威 id，就必须把
     * 存量行一起搬过去——否则"今日照护"按新 id 查本地会一条都查不到，页面上提醒全没了，
     * 对老人来说就是"我的提醒被删了"。
     *
     * 只有 `care_tasks` 和 `reminder_occurrences` 带 `elder_id`，其余表靠外键关联。
     *
     * `reminder_events.actor_id` 里内嵌的 `elder-1` 之类字符串**不改**：那是审计流水，
     * 记的是"当时以为自己在给谁干活"，事后改写会让流水失去可追溯性。
     */
    @Transaction
    open suspend fun adoptElderId(from: Long, to: Long) {
        if (from == to) return
        reassignTasks(from, to)
        reassignOccurrences(from, to)
    }

    @Query("SELECT occurrence_id FROM reminder_occurrences WHERE elder_id = :elderId")
    abstract suspend fun occurrenceIdsOf(elderId: Long): List<String>

    @Query(
        "DELETE FROM reminder_events WHERE occurrence_id IN "
            + "(SELECT occurrence_id FROM reminder_occurrences WHERE elder_id = :elderId)"
    )
    protected abstract suspend fun deleteEventsOf(elderId: Long): Int

    /**
     * 「换个人登」时清掉队列里**已经发完**的行，但**保留还没发出去的**。
     *
     * ## 为什么不能整表清空（曾经就是整表清空，出过事）
     *
     * 这一条曾经是 `DELETE FROM outbox`。后果是：老人点了「需要帮助」，事件刚落进
     * outbox 还没上传，恰好碰上身份切换（端侧从猜出来的 `elder_id` 换成服务端给的权威
     * 值，或换了个人登录）——那条求助就被删掉了。**手机里没有、云端也没有**，
     * 家属永远不会知道老人求过助。这是这个产品最不能发生的一类事：静默丢失求助。
     *
     * 保留 `pending` 行是安全的，而且比删掉更正确：这些命令里记着**发生时的身份**
     * （`request_json` 里的 `elder_id` / `created_by_id`），发上去只会让云端把那位老人
     * 真实做过的事补上；而"换个人登"要清的是**这台手机上给下一位用户看的本地副本**，
     * 不等于要抹掉前一位老人在云端的历史。原注释担心的"把刚清掉的数据在云端又建回来"，
     * 指的是这种"补历史"——但那本来就是该保留的事实。
     *
     * `sent` / `conflict` 属于终态，清掉它们只是回收空间。
     */
    @Query("DELETE FROM outbox WHERE status <> 'pending'")
    abstract suspend fun clearSettledOutbox(): Int

    @Query(
        "DELETE FROM reminder_occurrences WHERE elder_id = :elderId"
    )
    protected abstract suspend fun deleteOccurrencesOf(elderId: Long): Int

    @Query(
        "DELETE FROM schedule_versions WHERE task_id IN "
            + "(SELECT task_id FROM care_tasks WHERE elder_id = :elderId)"
    )
    protected abstract suspend fun deleteSchedulesOf(elderId: Long): Int

    @Query("DELETE FROM care_tasks WHERE elder_id = :elderId")
    protected abstract suspend fun deleteTasksOf(elderId: Long): Int

    /**
     * 「换个人登」：把这台手机上属于 [elderId] 的提醒**彻底删掉**。
     *
     * 与 [adoptElderId] 的区别是这个不可逆：那条是把行搬给另一个 id，这条是销毁。
     * 用它的场景只有一个——手机要递给别人用，前一位老人的用药/锻炼安排不该留在
     * 新用户的机器上。调用方**必须**先把后果讲清楚（见 `MainActivity.confirmSwitchUser`）。
     *
     * **删除顺序由外键决定，不能调换。** `reminder_events` / `reminder_occurrences` /
     * `schedule_versions` 三条外键全是 `onDelete = RESTRICT`，反过来的顺序会被 SQLite
     * 直接拒绝（而这恰恰是好事：删错顺序会立刻报错，而不是静默留下一批孤儿行）。
     *
     * 调用方还要**先把已武装的闹钟撤掉**：行删了但 `AlarmManager` 里的 `PendingIntent`
     * 还在，到点会弹一个指向已消失的 occurrence 的通知，点开是空的。
     */
    @Transaction
    open suspend fun wipeElder(elderId: Long) {
        deleteEventsOf(elderId)
        // 只清已经发完的：还没上行的求助/确认必须留住，否则本条路径会静默丢掉
        // 「老人点过求助」这件事（见 clearSettledOutbox 的说明）。
        clearSettledOutbox()
        deleteOccurrencesOf(elderId)
        deleteSchedulesOf(elderId)
        deleteTasksOf(elderId)
    }

    @Query("SELECT * FROM care_tasks WHERE task_id = :taskId")
    abstract suspend fun getTask(taskId: String): CareTaskEntity?

    @Query("SELECT occurrence_id FROM reminder_occurrences WHERE task_id = :taskId")
    abstract suspend fun occurrenceIdsOfTask(taskId: String): List<String>

    @Query(
        "DELETE FROM outbox WHERE occurrence_id IN " +
            "(SELECT occurrence_id FROM reminder_occurrences WHERE task_id = :taskId)",
    )
    protected abstract suspend fun deleteOutboxOfTask(taskId: String): Int

    @Query(
        "DELETE FROM reminder_events WHERE occurrence_id IN " +
            "(SELECT occurrence_id FROM reminder_occurrences WHERE task_id = :taskId)",
    )
    protected abstract suspend fun deleteEventsOfTask(taskId: String): Int

    @Query("DELETE FROM reminder_occurrences WHERE task_id = :taskId")
    protected abstract suspend fun deleteOccurrencesOfTask(taskId: String): Int

    @Query("DELETE FROM schedule_versions WHERE task_id = :taskId")
    protected abstract suspend fun deleteSchedulesOfTask(taskId: String): Int

    @Query("DELETE FROM care_tasks WHERE task_id = :taskId")
    protected abstract suspend fun deleteTask(taskId: String): Int

    /** 删除一条明确指定任务的全部本地痕迹；升级清理调试任务时使用。 */
    @Transaction
    open suspend fun purgeTask(taskId: String) {
        deleteOutboxOfTask(taskId)
        deleteEventsOfTask(taskId)
        deleteOccurrencesOfTask(taskId)
        deleteSchedulesOfTask(taskId)
        deleteTask(taskId)
    }

    @Query("SELECT * FROM schedule_versions WHERE task_id = :taskId ORDER BY version DESC LIMIT 1")
    abstract suspend fun getLatestSchedule(taskId: String): ScheduleVersionEntity?

    @Query(
        "SELECT * FROM reminder_occurrences WHERE task_id = :taskId " +
            "AND next_trigger_at_epoch_ms >= :fromEpochMs AND state IN ('scheduled', 'snoozed')",
    )
    abstract suspend fun getFuturePendingForTask(taskId: String, fromEpochMs: Long): List<ReminderOccurrenceEntity>

    /**
     * 某任务的全部实例，按计划时刻升序（含终态）。
     *
     * 与 [getFuturePendingForTask] 的区别是「不过滤状态、不按当前时钟过滤」：
     * 改计划之后要核对的是"这些天到底有没有一行"，而不是"有没有一行恰好还来得及"。
     * 目前服务于回归测试 `ReminderDaoScheduleRevisionTest`——那个 bug 的全部表现
     * 都藏在被过滤掉的那部分行里。
     */
    @Query("SELECT * FROM reminder_occurrences WHERE task_id = :taskId ORDER BY scheduled_at_epoch_ms")
    abstract suspend fun getOccurrencesForTask(taskId: String): List<ReminderOccurrenceEntity>

    // 从 protected 放开：拉取同步要用它恢复家属开回来的任务
    // （`SyncMerge.TaskDecision.ResumeLocal`），而它原来只服务于 pauseTaskPlan。
    @Query("UPDATE care_tasks SET is_active = :active, updated_at_epoch_ms = :nowEpochMs WHERE task_id = :taskId")
    abstract suspend fun setTaskActive(taskId: String, active: Boolean, nowEpochMs: Long): Int

    @Query("UPDATE schedule_versions SET effective_to = :effectiveTo WHERE schedule_id = :scheduleId")
    protected abstract suspend fun closeSchedule(scheduleId: String, effectiveTo: String): Int

    /**
     * 记下云端返回的权威任务版本号，供下一次上传做乐观锁。
     *
     * 只在**上传成功之后**写：这是从服务端学来的值，不是本地推理出来的。上传失败还
     * 照写，就会把一个本地臆测的版本号当成权威值，下一次请求带着它去比，比错的方向
     * 比不知道更糟——409 是终态，一次比错就永久卡死。
     */
    @Query("UPDATE care_tasks SET cloud_version = :cloudVersion WHERE task_id = :taskId")
    abstract suspend fun setCloudVersion(taskId: String, cloudVersion: Int): Int

    @Query(
        "UPDATE reminder_occurrences SET state = 'cancelled', state_version = state_version + 1, " +
            "updated_at_epoch_ms = :nowEpochMs WHERE occurrence_id = :occurrenceId " +
            "AND state_version = :expectedVersion AND state IN ('scheduled', 'snoozed')",
    )
    // 从 protected 放开：拉取同步要取消"云端已经没有"的那些（老人端删不掉行，
    // 因为 `reminder_events.occurrence_id` 是 RESTRICT 外键，只能标 cancelled）。
    abstract suspend fun cancelPendingOccurrence(
        occurrenceId: String,
        expectedVersion: Int,
        nowEpochMs: Long,
    ): Int

    @Transaction
    open suspend fun insertLocalTaskPlan(
        task: CareTaskEntity,
        schedule: ScheduleVersionEntity,
        occurrences: List<ReminderOccurrenceEntity>,
        outbox: OutboxEntity? = null,
    ) {
        check(countActiveTasks(task.elderId) < ReminderLimits.DAILY_TASKS) { "task_limit" }
        if (task.importance == "important") {
            check(countImportantActiveTasks(task.elderId) < ReminderLimits.DAILY_IMPORTANT_TASKS) {
                "important_task_limit"
            }
        }
        insertTask(task)
        insertSchedule(schedule)
        insertOccurrences(occurrences)
        if (outbox != null) insertOutbox(outbox)
    }

    @Transaction
    open suspend fun pauseTaskPlan(
        taskId: String,
        nowEpochMs: Long,
        deviceId: String,
        outbox: OutboxEntity? = null,
    ): List<ReminderOccurrenceEntity> {
        check(setTaskActive(taskId, false, nowEpochMs) == 1) { "task_not_found" }
        val pending = getFuturePendingForTask(taskId, nowEpochMs)
        pending.forEach { occurrence ->
            if (cancelPendingOccurrence(occurrence.occurrenceId, occurrence.stateVersion, nowEpochMs) == 1) {
                insertEvent(managementEvent(occurrence, "paused", nowEpochMs, deviceId))
            }
        }
        if (outbox != null) insertOutbox(outbox)
        return pending
    }

    @Transaction
    open suspend fun replaceTaskSchedule(
        taskId: String,
        previousScheduleId: String,
        previousEffectiveTo: String,
        schedule: ScheduleVersionEntity,
        occurrences: List<ReminderOccurrenceEntity>,
        deviceId: String,
        outbox: OutboxEntity? = null,
        nowEpochMs: Long,
    ): List<ReminderOccurrenceEntity> {
        val pending = getFuturePendingForTask(taskId, nowEpochMs)
        pending.forEach { occurrence ->
            if (cancelPendingOccurrence(occurrence.occurrenceId, occurrence.stateVersion, nowEpochMs) == 1) {
                insertEvent(managementEvent(occurrence, "rescheduled", nowEpochMs, deviceId))
            }
        }
        closeSchedule(previousScheduleId, previousEffectiveTo)
        insertSchedule(schedule)
        // 关键一步，顺序不能换：上面刚把这些时刻的行置成 `cancelled`，而下面
        // `insertOccurrences` 是 IGNORE 策略——同 id 的新行会被自己刚取消的那一行挡掉，
        // 表现是「把每天提醒改成连着 7 天之后，那 7 天一条都不响」，界面却提示已更新。
        //
        // 所以先把这批时刻里**被取消掉的**行恢复成待提醒，再插新行。只动 `cancelled`：
        // 已完成 / 求助 / 错过 / 正在响的行一律不碰，「终态不能重新打开」是产品地基。
        //
        // 不用 `REPLACE` 或 `@Upsert` 的原因见下方"拉取同步"那一段的第 1 条：
        // `INSERT OR REPLACE` 是先删后插，会被 `reminder_events.occurrence_id`
        // 的 RESTRICT 外键直接拒掉。
        reviveCancelledOccurrences(occurrences.map { it.occurrenceId }, nowEpochMs)
        insertOccurrences(occurrences)
        if (outbox != null) insertOutbox(outbox)
        return pending
    }

    // ==================== 拉取同步的读写入口 ====================
    //
    // 这一组是给 `CarePullWorker` 用的：把云端的权威状态搬到本地。
    //
    // 三条硬规则，每一条都对应一个"错了不会崩"的坑：
    //
    // 1. **绝不用 `OnConflictStrategy.REPLACE`。** SQLite 的 `INSERT OR REPLACE` 是先删
    //    后插，而 `reminder_events.occurrence_id` 是 `onDelete = RESTRICT` —— 会被外键
    //    直接拒掉。所以"更新已有行"一律走带守卫的 UPDATE，"插入新行"用 IGNORE。
    // 2. **每条 UPDATE 都带 `local_only = 0`。** 那是 `DebugReminderFactory` 造的调试行，
    //    云端根本不知道它存在，对账逻辑会把它判成"云端没有"。
    // 3. **带 `state_version = :expectedVersion` 守卫。** 拉取期间老人可能刚好点了确认，
    //    那条本地转换会把版本推进；版本不符就放弃这次云端应用（下次拉取再对齐），
    //    而不是把老人刚做的动作盖掉。

    /** 老人的全部任务，供对账逐条比对。 */
    @Query("SELECT * FROM care_tasks WHERE elder_id = :elderId")
    abstract suspend fun getTasks(elderId: Long): List<CareTaskEntity>

    /**
     * 这个任务本地已有哪几条计划（全部版本，不只是当前那条）。
     *
     * 对账要用它补齐**历史版本**：云端 `list_occurrences` 返回的每条 occurrence 都带着
     * 当时产出它的那个 `schedule_id`，而老人**换过计划**的提醒，那些旧 occurrence 仍挂在
     * 已关闭的旧计划上。本地若只建"当前那条"，旧 occurrence 一插就撞外键
     * （`reminder_occurrences.schedule_id` 是 NOT NULL 外键）。
     */
    @Query("SELECT schedule_id FROM schedule_versions WHERE task_id = :taskId")
    abstract suspend fun getScheduleIds(taskId: String): List<String>

    /** 该任务本地最大的计划版本号，用来给新插入的历史版本发不冲突的号。 */
    @Query("SELECT COALESCE(MAX(version), 0) FROM schedule_versions WHERE task_id = :taskId")
    abstract suspend fun maxScheduleVersion(taskId: String): Int

    /**
     * 待上传的目标 id，两类分开给。
     *
     * 三类任务级命令的 `occurrence_id` 列里存的是 **taskId**（见 `LocalTaskCreator` /
     * `LocalTaskEditor` 构造 outbox 的地方），只有 `occurrence_event` 存的才是真的
     * occurrence id。混在一起会让"这条 occurrence 有没有未上传的动作"永远判错。
     */
    @Query(
        "SELECT kind AS kind, occurrence_id AS targetId FROM outbox WHERE status = 'pending'",
    )
    abstract suspend fun getPendingTargets(): List<PendingTarget>

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    abstract suspend fun insertTasksIfAbsent(tasks: List<CareTaskEntity>): List<Long>

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    abstract suspend fun insertSchedulesIfAbsent(schedules: List<ScheduleVersionEntity>): List<Long>

    @Query(
        "UPDATE care_tasks SET title = :title, importance = :importance, " +
            "instructions = :instructions, updated_at_epoch_ms = :nowEpochMs " +
            "WHERE task_id = :taskId",
    )
    abstract suspend fun updateTaskMetadata(
        taskId: String,
        title: String,
        importance: String,
        instructions: String?,
        nowEpochMs: Long,
    ): Int

    /**
     * 采信云端的 occurrence 状态。
     *
     * 只写状态、版本、贪睡计数和下次触发时刻这几列：`scheduled_at` / `task_id` /
     * `schedule_id` 是"这条提醒属于谁、原本排在什么时候"，对账不该改它们
     * （改时刻应该是新插一条，不是把已有那条挪走）。
     *
     * `nextTriggerAtEpochMs` 必须一起写：`PendingAlarmRestorer` 是按这一列武装闹钟的，
     * 采信了云端的 snoozed 却不更新它，闹钟会在**错误的时间**响。
     */
    @Query(
        "UPDATE reminder_occurrences SET state = :newState, state_version = :newVersion, " +
            "snooze_count = :snoozeCount, next_trigger_at_epoch_ms = :nextTriggerAtEpochMs, " +
            "updated_at_epoch_ms = :nowEpochMs " +
            "WHERE occurrence_id = :occurrenceId AND state_version = :expectedVersion " +
            "AND local_only = 0",
    )
    abstract suspend fun applyCloudOccurrenceState(
        occurrenceId: String,
        expectedVersion: Int,
        newState: String,
        newVersion: Int,
        snoozeCount: Int,
        nextTriggerAtEpochMs: Long,
        nowEpochMs: Long,
    ): Int

    /**
     * 关闭同一个任务里除 [keepScheduleId] 之外所有还开着的计划版本。
     *
     * 云端返回的是**全部历史版本**，本地也可能留着几条开着的；采信了当前那条之后，
     * 其余几条必须关掉，否则它们会继续被 `materialize` 之类的逻辑当成生效计划。
     */
    @Query(
        "UPDATE schedule_versions SET effective_to = :effectiveTo " +
            "WHERE task_id = :taskId AND schedule_id <> :keepScheduleId AND effective_to IS NULL",
    )
    abstract suspend fun closeOtherSchedules(
        taskId: String,
        keepScheduleId: String,
        effectiveTo: String,
    ): Int

    /** 待上传目标的一行：[kind] 决定 [targetId] 是 taskId 还是 occurrenceId。 */
    data class PendingTarget(
        @androidx.room.ColumnInfo(name = "kind") val kind: String,
        @androidx.room.ColumnInfo(name = "targetId") val targetId: String,
    )

    // ==================== 滚动物化（补种未来） ====================

    /**
     * 补种要处理的任务：每个还有效的计划一行。
     *
     * 只取 `is_active = 1` 且计划还没结束的——暂停中的任务不该被悄悄补出新的未来实例，
     * 否则老人点过「暂停」之后提醒会自己回来。
     *
     * `MAX(version)` 取最新计划版本：改过时间的任务会留下「已关闭的旧版本 + 开放的
     * 新版本」，补种必须按新的那个算时刻，否则补出来的是已经被改掉的旧时间。
     *
     * 调试提醒必须在查询层排除。旧版调试任务带着 `00:00` 的开放计划，曾被这里补成
     * 每天午夜的「测试吃药提醒」；只在 Worker 里判断很容易被别的调用方再次漏掉。
     */
    @Query(
        "SELECT t.task_id AS task_id, t.elder_id AS elder_id, s.* " +
            "FROM care_tasks t JOIN schedule_versions s ON s.task_id = t.task_id " +
            "WHERE t.is_active = 1 " +
            "AND NOT (t.created_by_type = 'system' AND t.created_by_id = 'debug') " +
            "AND (s.effective_to IS NULL OR s.effective_to >= date('now','localtime')) " +
            "AND s.version = (SELECT MAX(version) FROM schedule_versions WHERE task_id = t.task_id)",
    )
    abstract suspend fun getReplenishTargets(): List<ReplenishTarget>

    /**
     * 某任务已经排到的最晚时刻，用来决定"从哪一天接着补"。
     *
     * 取所有状态而不是只取 pending：`snapshots` 里 `cancelled` 的行也占着
     * `(task_id, scheduled_at_epoch_ms)` 这个唯一索引，补种时会把它们覆盖回
     * `scheduled`（见 `restoreOrInsertOccurrences`），所以它们同样代表"这一天已经有了"。
     */
    @Query("SELECT MAX(scheduled_at_epoch_ms) FROM reminder_occurrences WHERE task_id = :taskId")
    abstract suspend fun latestScheduledAt(taskId: String): Long?

    private fun managementEvent(
        occurrence: ReminderOccurrenceEntity,
        eventType: String,
        nowEpochMs: Long,
        deviceId: String,
    ): ReminderEventEntity = ReminderEventEntity(
        eventUuid = java.util.UUID.randomUUID().toString(),
        occurrenceId = occurrence.occurrenceId,
        eventType = eventType,
        fromState = occurrence.state,
        toState = "cancelled",
        resultingStateVersion = occurrence.stateVersion + 1,
        actorType = "elder",
        actorId = "elder-${occurrence.elderId}",
        deviceId = deviceId,
        occurredAtEpochMs = nowEpochMs,
        payloadJson = "{}",
    )
}

/**
 * 状态转换的落库结果。
 *
 * [LOST_RACE] 表示该实例已被另一条更早/并发的转换推进，本次转换按设计放弃，
 * 调用方应静默返回，不要当作错误处理。
 */
enum class PersistOutcome { APPLIED, LOST_RACE }

/** [ReminderDao.countOccurrencesByState] 的投影：一个状态一行。 */
data class OccurrenceStateCount(
    @androidx.room.ColumnInfo(name = "state") val state: String,
    @androidx.room.ColumnInfo(name = "occurrence_count") val count: Int,
)

data class PendingOccurrence(
    @Embedded val occurrence: ReminderOccurrenceEntity,
    @androidx.room.ColumnInfo(name = "importance") val importance: String,
) {
    val isImportant: Boolean get() = importance == "important"
}

/**
 * 滚动物化（补种未来）的一行：一个还有效的任务 + 它当前生效的计划版本。
 *
 * `@Embedded` 放的是 `schedule_versions` 的整行（`getReplenishTargets` 里 `s.*`），
 * 所以 `localTime` / `timezone` / `effectiveFrom` / `effectiveTo` / `timeoutMinutes`
 * 都能直接用——补种出来的实例必须与这个计划完全一致。
 *
 * **`taskId` 只从 `schedule` 上取**：`schedule_versions` 自己就有 `task_id` 列，
 * 再单独声明一个 `taskId` 字段会让 Room 报 "Multiple fields have the same columnName"。
 */
data class ReplenishTarget(
    @androidx.room.ColumnInfo(name = "elder_id") val elderId: Long,
    @Embedded val schedule: ScheduleVersionEntity,
)

data class ReminderDetails(
    @Embedded val occurrence: ReminderOccurrenceEntity,
    @androidx.room.ColumnInfo(name = "task_title") val title: String,
    @androidx.room.ColumnInfo(name = "task_kind") val taskType: String,
    @androidx.room.ColumnInfo(name = "task_instructions") val instructions: String?,
    @androidx.room.ColumnInfo(name = "timeout_minutes") val timeoutMinutes: Int,
    @androidx.room.ColumnInfo(name = "importance") val importance: String,
) {
    /** 重新武装闹钟时决定降级时间窗的宽窄，见 `ReminderAlarmLadder`。 */
    val isImportant: Boolean get() = importance == "important"
}
