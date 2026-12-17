// 只读查看火花数据库（data/spark.db）概况。
// 用法：bun scripts/dbstat.ts
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const dbPath = process.env.SPARK_DB_PATH || join('data', 'spark.db')
if (!existsSync(dbPath)) {
  console.error(`数据库不存在：${dbPath}（先运行一次续火任务生成）`)
  process.exit(1)
}

const db = new Database(dbPath, { readonly: true })

console.log('按天统计：')
for (const row of db
  .query<{ day: string; n: number; bad: number }, []>(
    `SELECT day, COUNT(*) AS n, SUM(CASE WHEN days IS NULL THEN 1 ELSE 0 END) AS bad
     FROM spark_history GROUP BY day ORDER BY day`,
  )
  .all()) {
  console.log(`  ${row.day}  ${row.n} 条（无天数 ${row.bad}）`)
}

console.log('最新一天明细：')
for (const row of db
  .query<{ friend: string; days: number | null; raw: string }, []>(
    `SELECT friend, days, raw FROM spark_history
     WHERE day = (SELECT MAX(day) FROM spark_history) ORDER BY days DESC`,
  )
  .all()) {
  console.log(`  ${row.friend}\t${row.days ?? '-'}\t${row.raw}`)
}

db.close()
