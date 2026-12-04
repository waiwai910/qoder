package cn.mypangduner.elder.data.local

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(
    tableName = "reminder_events",
    foreignKeys = [
        ForeignKey(
            entity = ReminderOccurrenceEntity::class,
            parentColumns = ["occurrence_id"],
            childColumns = ["occurrence_id"],
            onDelete = ForeignKey.RESTRICT,
        ),
    ],
    indices = [Index(value = ["occurrence_id", "occurred_at_epoch_ms"])],
)
data class ReminderEventEntity(
    @PrimaryKey @ColumnInfo(name = "event_uuid") val eventUuid: String,
    @ColumnInfo(name = "occurrence_id") val occurrenceId: String,
    @ColumnInfo(name = "event_type") val eventType: String,
    @ColumnInfo(name = "from_state") val fromState: String,
    @ColumnInfo(name = "to_state") val toState: String,
    @ColumnInfo(name = "resulting_state_version") val resultingStateVersion: Int,
    @ColumnInfo(name = "actor_type") val actorType: String,
    @ColumnInfo(name = "actor_id") val actorId: String,
    @ColumnInfo(name = "device_id") val deviceId: String,
    @ColumnInfo(name = "occurred_at_epoch_ms") val occurredAtEpochMs: Long,
    @ColumnInfo(name = "payload_json") val payloadJson: String,
)
