package cn.mypangduner.elder.data.local

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "outbox",
    indices = [Index(value = ["status", "next_attempt_at_epoch_ms"])],
)
data class OutboxEntity(
    @PrimaryKey @ColumnInfo(name = "event_uuid") val eventUuid: String,
    val kind: String = "occurrence_event",
    @ColumnInfo(name = "occurrence_id") val occurrenceId: String,
    @ColumnInfo(name = "request_json") val requestJson: String,
    val status: String,
    @ColumnInfo(name = "attempt_count") val attemptCount: Int,
    @ColumnInfo(name = "next_attempt_at_epoch_ms") val nextAttemptAtEpochMs: Long,
    @ColumnInfo(name = "last_error") val lastError: String?,
    @ColumnInfo(name = "created_at_epoch_ms") val createdAtEpochMs: Long,
    @ColumnInfo(name = "sent_at_epoch_ms") val sentAtEpochMs: Long?,
)
