package cn.mypangduner.elder.sync

import android.content.Context
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import cn.mypangduner.elder.reminder.ReminderMissedScanWorker
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

object CareSyncScheduler {
    private val networkConstraint = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .build()

    /**
     * 一次上传（有东西要发时调）。
     *
     * ## 为什么是 `REPLACE` 而不是 `KEEP`（真机上出过事）
     *
     * 原来用 `KEEP`："已经有一条在排队/在跑，新的这次就丢掉"。这在**队列健康**时是对的，
     * 但 `KEEP` 无法区分"有一条正在跑"和"有一条卡住了"。
     *
     * 真机实测（小米 M2102J2SC，2026-09-30）：手机进程被系统清掉之后，WorkManager 里
     * 已经入队的那条上传任务**再也没被执行过**，而它的状态一直是"排队中"、尝试次数 0。
     * 于是此后每一次 `enqueueOutbox` 都变成空操作——老人点了「需要帮助」，事件记在了
     * Room 里，**却永远发不出去**；我们自己的日志里一条错误都没有。
     *
     * `REPLACE` 让"我现在就要求传一次"这个意图**一定**落到一条新的任务上。代价是可能
     * 打断一条正在跑的上传——而 [OutboxUploadWorker] 是幂等的（靠 `event_uuid`），
     * 打断后重跑的代价远小于"事件永远发不出去"。
     */
    fun enqueueOutbox(context: Context) {
        val request = OneTimeWorkRequestBuilder<OutboxUploadWorker>()
            .setConstraints(networkConstraint)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            OUTBOX_WORK_NAME,
            ExistingWorkPolicy.REPLACE,
            request,
        )
    }

    /**
     * 定期把积压的发出去。
     *
     * ## 周期只能是 15 分钟（Android 的硬性规定）
     *
     * 这里原本想改成 2 分钟好让"求助"尽快到家属眼前，实测发现**写 2 分钟也会变成
     * 15 分钟**：`PeriodicWorkRequest` 的最小周期是 `MIN_PERIODIC_INTERVAL_MILLIS`
     * （15 分钟），`WorkSpec.setPeriodic` 会把它夹上去。所以"缩短周期"这条路走不通。
     *
     * 真正让求助**分钟级**到达家属的是另外两条路，它们都不受这个下限约束：
     *   1. `ReminderActionApplier` 在落库之后立刻 `enqueueOutbox`（那一刻老人在用手机）；
     *   2. 老人端回到前台时的 `enqueuePull`（先上传后拉取）。
     * 周期任务退化成"兜底"——它只负责 App 长时间没人打开时别把东西一直攒着。
     *
     * unique name 仍然换了新的：`KEEP` 策略下改周期对已装设备不生效，必须用一个
     * 没见过的名字才会真正重新注册（这条坑注释里记过一次）。
     */
    fun ensurePeriodicSync(context: Context) {
        val request = PeriodicWorkRequestBuilder<OutboxUploadWorker>(MIN_PERIODIC_MINUTES, TimeUnit.MINUTES)
            .setConstraints(networkConstraint)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC_WORK_NAME_V2,
            ExistingPeriodicWorkPolicy.KEEP,
            request,
        )
    }

    /**
     * 设备健康的周期上报，与 outbox 分开两条工作线。
     *
     * 初值延迟 2 分钟是刻意错开相位：两者都以网络为约束，同时被唤醒会抢同一个弱网窗口，
     * 而它们之间没有依赖关系（健康上报读的是本地库，不依赖 outbox 是否上传成功）。
     */
    fun ensurePeriodicDeviceReport(context: Context) {
        val request = PeriodicWorkRequestBuilder<DeviceReportWorker>(6, TimeUnit.HOURS)
            .setConstraints(networkConstraint)
            .setInitialDelay(2, TimeUnit.MINUTES)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            DEVICE_REPORT_WORK_NAME,
            ExistingPeriodicWorkPolicy.KEEP,
            request,
        )
    }

    /**
     * 先上传、再拉取（老人端回到前台、或家属改完东西之后调）。
     *
     * 链式顺序不变：反过来的话，本地刚做完、还没上行的动作会被云端的旧状态照着
     * "云端权威"覆盖一遍。`SyncMerge` 里的 `pending` 护栏挡得住，但先上行能少一堆
     * 无谓的版本冲突。
     *
     * 策略从 `KEEP` 改成 `REPLACE`，理由与 [enqueueOutbox] 相同：`KEEP` 会把
     * "现在拉一次"这个请求丢进一条可能已经卡死的旧链里。这一条尤其要紧——它同时
     * 承担着**把老人的求助送到家属眼前**的职责。
     */
    fun enqueuePull(context: Context) {
        val upload = OneTimeWorkRequestBuilder<OutboxUploadWorker>()
            .setConstraints(networkConstraint)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        val pull = OneTimeWorkRequestBuilder<CarePullWorker>()
            .setConstraints(networkConstraint)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).beginUniqueWork(
            PULL_WORK_NAME,
            ExistingWorkPolicy.REPLACE,
            upload,
        ).then(pull).enqueue()
    }

    /**
     * 周期拉取，兜住"App 一直没被打开"的情况。
     *
     * 同样受 Android 的 15 分钟下限约束（见 [ensurePeriodicSync] 的说明），所以这里
     * 写的是 [MIN_PERIODIC_MINUTES]，别再试图写更小的值——那只会被静默夹到 15 分钟，
     * 让人以为改生效了。家属端要及时看到变化，靠的是老人端**有动作就立刻上传**。
     *
     * 仍然换新 unique name：`KEEP` 下改周期对已装设备不生效。
     */
    fun ensurePeriodicPull(context: Context) {
        val request = PeriodicWorkRequestBuilder<CarePullWorker>(MIN_PERIODIC_MINUTES, TimeUnit.MINUTES)
            .setConstraints(networkConstraint)
            .setInitialDelay(1, TimeUnit.MINUTES)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC_PULL_WORK_NAME_V2,
            ExistingPeriodicWorkPolicy.KEEP,
            request,
        )
    }

    /**
     * 周期补种：把未来 31 天的待提醒补齐，**不需要网络**。
     *
     * 为什么单独有这一条、而且不带网络约束：断网一个月是它唯一要应对的场景。
     * 端侧只在新建/修改提醒时物化 31 天，之后如果没有网络、老人也不打开 App，
     * 窗口用光就变成"一条都不会响"且没有任何提示。详见 [ReminderReplenishWorker]。
     *
     * 周期取 24 小时、初值延迟 10 分钟：窗口是 31 天，一天补一次远远够用，
     * 也没必要更频繁地去动 WorkManager 的执行窗口（省电）。
     */
    fun ensurePeriodicReplenish(context: Context) {
        val request = PeriodicWorkRequestBuilder<ReminderReplenishWorker>(24, TimeUnit.HOURS)
            .setInitialDelay(10, TimeUnit.MINUTES)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC_REPLENISH_WORK_NAME,
            ExistingPeriodicWorkPolicy.KEEP,
            request,
        )
    }

    /**
     * 「绝不能零提醒」的兜底扫描：定期把"到点了却还没响"的提醒捞回来。
     *
     * **一个周期任务，而不是每条提醒一个一次性任务。** 后者在真机上把系统作业配额吃光
     * （301 条 vs 配额 75），连带让上传求助的任务永远排不上期——详见
     * [ReminderMissedScanWorker] 的类注释。
     *
     * 不设网络约束：这正是"闹钟被系统丢了"的场景，跟有没有网无关。
     */
    fun ensureMissedScan(context: Context) {
        val request = PeriodicWorkRequestBuilder<ReminderMissedScanWorker>(
            ReminderMissedScanWorker.INTERVAL_MINUTES, TimeUnit.MINUTES,
        )
            .setInitialDelay(2, TimeUnit.MINUTES)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            ReminderMissedScanWorker.UNIQUE_NAME,
            ExistingPeriodicWorkPolicy.KEEP,
            request,
        )
    }

    /**
     * 清理旧版本留下的"每条提醒一个兜底任务"。
     *
     * 那些任务的名字形如 `care-alarm-backstop-<occurrenceId>`，**一条一个名字**，
     * 所以没法用 `cancelUniqueWork` 批量清。它们在应用升级后仍然躺在队列里继续占配额
     * （真机实测 301 条），必须按类名标签找出来逐条取消。
     *
     * 用**不能取消的 IO 协程**而不是 `WorkManager.getWorkInfosByTag` 的回调：
     * 后者要 `MoreExecutors.directExecutor()`，为这一处清理再拉一个 Guava 依赖不值得。
     * 清理本身是本地数据库操作，几十毫秒；失败只记日志——它只是回收空间，不影响任何功能。
     *
     * 只在升级后的头几次启动有活干，清完就是几次空查询。
     */
    fun pruneLegacyBackstopWork(context: Context) {
        val appContext = context.applicationContext
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            runCatching {
                val workManager = WorkManager.getInstance(appContext)
                // 每次启动都清一遍，而不是"只清一次"：这件事是幂等的，而"只清一次"需要
                // 再存一个开关，多一个会写错的持久化状态。清空之后这几句就是空查询，
                // 代价可以忽略。
                workManager.cancelAllWorkByTag(LEGACY_BACKSTOP_TAG)
            }.onFailure { Log.w(TAG, "清理旧版兜底任务失败", it) }
        }
    }

    private const val TAG = "PangdunerSync"

    /**
     * 旧版"每条提醒一个兜底任务"所用的标签。
     *
     * **必须是完整类名**：WorkManager 给每个请求自动打的标签是
     * `cn.mypangduner.elder.reminder.ReminderAlarmBackstopWorker`，
     * 不是短类名 `ReminderAlarmBackstopWorker`——真机上按短名查过，一条都匹配不到，
     * 于是 30 条旧任务继续占着 18 个系统作业槽（这一步踩过一次）。
     */
    private const val LEGACY_BACKSTOP_TAG =
        "cn.mypangduner.elder.reminder.ReminderAlarmBackstopWorker"

    private const val OUTBOX_WORK_NAME = "care-outbox-upload"
    private const val PERIODIC_WORK_NAME = "care-outbox-periodic-recovery"
    // 改周期必须换新名字（KEEP 下改周期对已装设备不生效）。
    private const val PERIODIC_WORK_NAME_V2 = "care-outbox-periodic-2min"
    private const val DEVICE_REPORT_WORK_NAME = "care-device-report"
    private const val PULL_WORK_NAME = "care-pull-reconcile"
    private const val PERIODIC_PULL_WORK_NAME = "care-pull-periodic"
    private const val PERIODIC_PULL_WORK_NAME_V2 = "care-pull-periodic-2min"
    private const val PERIODIC_REPLENISH_WORK_NAME = "care-reminder-replenish"

    /**
     * 周期任务的最小间隔，单位分钟。
     *
     * **15 是 Android 的下限**（`WorkSpec.MIN_PERIODIC_INTERVAL_MILLIS`），写更小的值
     * 会被静默夹到 15。把它写成具名常量，是为了让下一个人一眼看到"这里不是随便定的"，
     * 而不是又试着改成 2 分钟再发现没用。
     */
    private const val MIN_PERIODIC_MINUTES = 15L
}
