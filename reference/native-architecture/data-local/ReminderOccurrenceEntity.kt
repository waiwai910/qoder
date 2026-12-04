package cn.mypangduner.elder.data.local

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "reminder_occurrences",
    foreignKeys = [
        ForeignKey(
            entity = CareTaskEntity::class,
            parentColumns = ["task_id"],
            childColumns = ["task_id"],
            onDelete = ForeignKey.RESTRICT,
        ),
        ForeignKey(
            entity = ScheduleVersionEntity::class,
            parentColumns = ["schedule_id"],
            childColumns = ["schedule_id"],
            onDelete = ForeignKey.RESTRICT,
        ),
    ],
    indices = [
        Index(value = ["task_id"]),
        Index(value = ["schedule_id"]),
        Index(value = ["elder_id", "scheduled_at_epoch_ms"]),
        Index(value = ["task_id", "scheduled_at_epoch_ms"], unique = true),
    ],
)
data class ReminderOccurrenceEntity(
    @PrimaryKey @ColumnInfo(name = "occurrence_id") val occurrenceId: String,
    @ColumnInfo(name = "task_id") val taskId: String,
    @ColumnInfo(name = "schedule_id") val scheduleId: String,
    @ColumnInfo(name = "elder_id") val elderId: Long,
    @ColumnInfo(name = "scheduled_at_epoch_ms") val scheduledAtEpochMs: Long,
    @ColumnInfo(name = "timeout_at_epoch_ms") val timeoutAtEpochMs: Long,
    val state: String,
    @ColumnInfo(name = "state_version") val stateVersion: Int,
    @ColumnInfo(name = "snooze_count") val snoozeCount: Int,
    @ColumnInfo(name = "next_trigger_at_epoch_ms") val nextTriggerAtEpochMs: Long,
    @ColumnInfo(name = "updated_at_epoch_ms") val updatedAtEpochMs: Long,
    @ColumnInfo(name = "local_only") val localOnly: Boolean = false,
)
