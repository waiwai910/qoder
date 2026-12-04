package cn.mypangduner.elder.data.local

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [
        CareTaskEntity::class,
        ScheduleVersionEntity::class,
        ReminderOccurrenceEntity::class,
        ReminderEventEntity::class,
        OutboxEntity::class,
    ],
    version = 5,
    exportSchema = true,
)
abstract class CareDatabase : RoomDatabase() {
    abstract fun reminderDao(): ReminderDao

    companion object {
        @Volatile private var instance: CareDatabase? = null

        fun getInstance(context: Context): CareDatabase =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                context.applicationContext,
                CareDatabase::class.java,
                "pangduner-care.db",
                ).addMigrations(MIGRATION_1_2, MIGRATION_2_3, MIGRATION_3_4, MIGRATION_4_5)
                    .build().also { instance = it }
            }

        private val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "ALTER TABLE reminder_occurrences " +
                        "ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0",
                )
            }
        }

        private val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "ALTER TABLE outbox ADD COLUMN kind TEXT NOT NULL DEFAULT 'occurrence_event'",
                )
            }
        }

        private val MIGRATION_3_4 = object : Migration(3, 4) {
            override fun migrate(db: SupportSQLiteDatabase) {
                // 云端 reminder_occurrences 初始版本为 1。只修正尚未执行的云端任务，
                // 调试用 local_only 实例仍保持原有本地版本语义。
                db.execSQL(
                    "UPDATE reminder_occurrences SET state_version = 1 " +
                        "WHERE local_only = 0 AND state = 'scheduled' AND state_version = 0",
                )
            }
        }

        /**
         * 给任务加上云端的权威版本号。
         *
         * 存量行一律填 1，而不是留 0 或 NULL：升级前已经同步过的任务，云端
         * `care_tasks.version` 就是 1（创建时写死 1、之后只有暂停/恢复和改计划会 +1），
         * 而这两类操作在升级前**必然 409、压根没成功过**，所以云端不可能大于 1。
         * 填 1 让老任务在升级后第一次修改就能过乐观锁，不需要先失败一次去学版本号。
         *
         * `local_only` 的调试任务不走云端，这个值对它没有意义但也无害。
         */
        private val MIGRATION_4_5 = object : Migration(4, 5) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "ALTER TABLE care_tasks ADD COLUMN cloud_version INTEGER NOT NULL DEFAULT 1",
                )
            }
        }
    }
}
