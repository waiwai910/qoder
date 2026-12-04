package cn.mypangduner.elder.data.local

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "care_tasks",
    indices = [Index(value = ["elder_id", "is_active"])],
)
data class CareTaskEntity(
    @PrimaryKey @ColumnInfo(name = "task_id") val taskId: String,
    @ColumnInfo(name = "elder_id") val elderId: Long,
    val title: String,
    @ColumnInfo(name = "task_type") val taskType: String,
    val importance: String,
    val instructions: String?,
    @ColumnInfo(name = "created_by_type") val createdByType: String,
    @ColumnInfo(name = "created_by_id") val createdById: String,
    @ColumnInfo(name = "is_active") val isActive: Boolean,
    @ColumnInfo(name = "created_at_epoch_ms") val createdAtEpochMs: Long,
    @ColumnInfo(name = "updated_at_epoch_ms") val updatedAtEpochMs: Long,
    /**
     * 云端 `care_tasks.version` 的本地副本，专供 `expected_task_version` 用。
     *
     * **不能拿 `schedule_versions.version` 代替**：那是计划版本的计数，服务端比的是
     * 任务版本的计数，两个数字各加各的（暂停只加任务版本、不加计划版本）。混用之后
     * 第二次修改必然 409，而 409 在 outbox 里是**终态、永不重试**——本地改得动、
     * 云端永远收不到，且没有任何自愈路径。
     *
     * 默认 1：新建的任务在云端就是 `version = 1`（`create_task_with_schedule`）。
     * 每次上传成功后由 [cn.mypangduner.elder.sync.OutboxUploadWorker] 把响应体里的
     * 权威版本写回来。
     */
    @ColumnInfo(name = "cloud_version", defaultValue = "1") val cloudVersion: Int = 1,
)
