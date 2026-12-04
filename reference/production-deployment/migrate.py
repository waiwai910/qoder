"""对已有 PostgreSQL 数据库顺序执行尚未记录的 SQL 迁移。"""
from pathlib import Path

from db import get_conn


MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "database" / "migrations"


def migrate() -> list[str]:
    applied_now: list[str] = []
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations ("
                "version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())"
            )
            cur.execute("SELECT version FROM schema_migrations")
            applied = {row["version"] for row in cur.fetchall()}

        for path in sorted(MIGRATIONS_DIR.glob("*.sql")):
            if path.name in applied:
                continue
            sql = path.read_text(encoding="utf-8")
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute(sql, prepare=False)
                    cur.execute(
                        "INSERT INTO schema_migrations (version) VALUES (%s)",
                        (path.name,),
                    )
            applied_now.append(path.name)
    return applied_now


if __name__ == "__main__":
    changed = migrate()
    print("已应用迁移：" + (", ".join(changed) if changed else "无（数据库已是最新）"))
