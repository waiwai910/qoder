package cn.mypangduner.elder.data.local

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "schedule_versions",
    foreignKeys = [
        ForeignKey(
            entity = CareTaskEntity::class,
            parentColumns = ["task_id"],
            childColumns = ["task_id"],
            onDelete = ForeignKey.RESTRICT,
        ),
    ],
    indices = [
        Index(value = ["task_id"]),
        Index(value = ["task_id", "version"], unique = true),
    ],
)
data class ScheduleVersionEntity(
    @PrimaryKey @ColumnInfo(name = "schedule_id") val scheduleId: String,
    @ColumnInfo(name = "task_id") val taskId: String,
    val version: Int,
    @ColumnInfo(name = "local_time") val localTime: String,
    val timezone: String,
    @ColumnInfo(name = "days_of_week") val daysOfWeek: String,
    @ColumnInfo(name = "effective_from") val effectiveFrom: String,
    @ColumnInfo(name = "effective_to") val effectiveTo: String?,
    @ColumnInfo(name = "timeout_minutes") val timeoutMinutes: Int,
    @ColumnInfo(name = "created_at_epoch_ms") val createdAtEpochMs: Long,
)
