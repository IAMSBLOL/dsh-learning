import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const root = fileURLToPath(new URL("../../", import.meta.url));

export interface SessionRecord {
  id: string;
  ownerId: string | null;
  modelName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRegistry {
  create(id: string, modelName?: string | null): void;
  find(id: string): SessionRecord | undefined;
  touch(id: string): void;
  close(): void;
}

/** sessions 表的原始行形状(蛇形命名)。跨边界时用 zod 校验,不再用 `as` 断言。 */
const sessionRowSchema = z.object({
  id: z.string(),
  owner_id: z.string().nullable(),
  model_name: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

/**
 * 迁移 = 对数据库结构(schema)做"只增不改"的版本化改动。
 * 为什么不能像最早那样直接一句 `CREATE TABLE IF NOT EXISTS sessions` 完事?
 * 因为那句话只能"建一张还不存在的表",永远无法给已存在的表加列/加索引/改约束。
 * 所以每次要改结构时,就【新增】一条 version 更高的迁移,绝不回头改已经发布过的旧迁移。
 */
interface Migration {
  version: number; // 单调递增的版本号:既决定执行顺序,也是"这条迁移有没有应用过"的唯一标识
  up: string; // 一条或多条 SQL,描述"从上一个版本升到本版本"需要做的结构改动
}

// 迁移列表:严格按 version 从小到大排列,新改动追加到数组末尾。
// 将来要加索引,就这样追加一条(而不是去改已经发布的旧迁移):
//   { version: 3, up: "CREATE INDEX idx_sessions_updated ON sessions(updated_at);" }
const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: `
      CREATE TABLE sessions (
        id         TEXT PRIMARY KEY,
        owner_id   TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    // 给已存在的 sessions 表增加一列。
    // SQLite 的 ADD COLUMN 只支持"追加到末尾"，不能指定位置;
    // 没写 NOT NULL 也没给 DEFAULT，存量行的 model_name 自动为 NULL。
    up: "ALTER TABLE sessions ADD COLUMN model_name TEXT;",
  },
];

/** 判断某张表是否存在(查 SQLite 的内置目录表 sqlite_master)。 */
function tableExists(db: DatabaseSync, name: string): boolean {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined
  );
}

/**
 * 把"尚未应用"的迁移按版本顺序补跑一遍,让库结构收敛到最新版本。
 *
 * 这么写的理由,拆成四点:
 * 1. 要一张记账的元数据表 schema_migrations —— 没有它,程序无法判断
 *    "这是个新库还是老库、该补哪些迁移"。它是迁移机制的地基。
 * 2. 启动时把已应用版本读进 Set,凡是 Set 里【没有】的就补跑,已存在的跳过。
 *    于是重启多少次都不会重复执行,天然幂等(新库从 1 推到底,老库只补增量)。
 * 3. 每条迁移单独包在 BEGIN...COMMIT 事务里:要么整条成功,要么整体回滚,
 *    绝不留下"执行到一半"的残缺结构。每条是独立的原子单位,
 *    所以版本 2 失败不会连累已经成功提交的版本 1。
 * 4. 失败时先 ROLLBACK 再 throw:撤销半截改动,并让启动当场报错,
 *    而不是悄悄带着一套坏掉的结构继续跑。
 */
function migrate(db: DatabaseSync): void {
  // 元数据表用 IF NOT EXISTS 建:它必须"最先、且幂等"地存在。
  // 注意它不放进 MIGRATIONS 列表——因为迁移机制本身依赖它,属于自举(bootstrap),
  // 放进迁移列表就变成"鸡生蛋"了。
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
  );

  // 读出"这个库已经应用过哪些版本",存进 Set。
  // 作用:①去重;②O(1) 判断"某版本是否已应用"。
  // Number(row.version):.all() 返回的字段是联合类型(可能 number/bigint/string),统一转成 number 再比较。
  const applied = new Set<number>();
  for (const row of db.prepare("SELECT version FROM schema_migrations").all()) {
    applied.add(Number(row.version));
  }

  // —— 基线(baseline):识别"迁移系统上线之前"就已经存在的旧库 ——
  // 这种旧库是旧代码直接建好 sessions 表、但没记过 schema_migrations 的产物。
  // 若不处理,version 1 会被当成"没应用过"再跑一遍 CREATE TABLE,直接撞 "table sessions already exists"。
  // 处理方式:记账表为空 + sessions 已存在 → 认定为旧库,把 version 1 直接记为"已应用(基线)",
  // 不再执行它的 DDL。前提:旧库的 sessions 结构与 version 1 的产物完全一致(此处确实一致)。
  if (applied.size === 0 && tableExists(db, "sessions")) {
    db.exec("BEGIN");
    try {
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        1, // 基线版本:旧库已经等价于 version 1 的结构
        new Date().toISOString(),
      );
      db.exec("COMMIT");
      applied.add(1); // 同步进内存 Set,让下面的循环跳过 version 1
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // 按 version 顺序逐个检查:应用过的跳过,没应用过的进入事务执行。
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue; // 幂等核心:不重复执行已上线的迁移

    db.exec("BEGIN"); // 开启事务:下面的"结构改动 + 记账"要么一起成、要么一起作废
    try {
      db.exec(migration.up); // 执行本版本的结构改动(建表/加列/加索引…)

      // 改动成功后才记账,把 (version, applied_at) 写进 schema_migrations。
      // 这条 INSERT 与上面的 migration.up 在同一个事务里,所以
      // "结构已改"与"已记账"会同时提交或同时回滚,两者永不脱节。
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        new Date().toISOString(), // applied_at = 何时应用,留一条审计痕迹
      );

      db.exec("COMMIT"); // 全部成功:提交事务,这个版本正式生效
    } catch (error) {
      db.exec("ROLLBACK"); // 中途失败:撤销本事务里已经做过的所有改动
      throw error; // 再往上抛,让启动直接失败,而不是带着半套 schema 继续运行
    }
  }
}

export function createSessionRegistry(
  databasePath: string = resolve(root, "server-data", "registry.sqlite"),
): SessionRegistry {
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);

  // —— 连接级配置:以下 PRAGMA 大多只对"当前连接"生效,所以放在每次打开后立刻设置 ——

  // journal_mode = WAL:把日志模式从默认的"回滚日志(DELETE)"换成"预写日志(WAL)"。
  // 效果是"单写多读":一个进程在写时,其他进程仍能读,读写互不阻塞;崩溃恢复也更快。
  // 该值会持久化进库文件,但每次打开显式设一次更自文档。
  db.exec("PRAGMA journal_mode = WAL;");

  // busy_timeout = 5000:本连接拿不到写锁(被别的连接占用)时,最多重试等待 5000 毫秒,
  // 而不是立刻抛 SQLITE_BUSY。多进程/多连接同时写同一个库时,靠它避免"碰一下锁就炸"。
  db.exec("PRAGMA busy_timeout = 5000;");

  // foreign_keys = ON:SQLite 默认【关闭】外键约束!打开后,违反外键的写入才会被数据库拒绝。
  // 当前 sessions 表还没外键,但这是"默认就该开"的防护,免得将来加外键关系时忘了开而出事故。
  db.exec("PRAGMA foreign_keys = ON;");

  migrate(db);

  const insert = db.prepare(
    `INSERT INTO sessions (id, owner_id, model_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  );
  const select = db.prepare(
    "SELECT id, owner_id, model_name, created_at, updated_at FROM sessions WHERE id = ?",
  );
  const update = db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?");

  return {
    create(id, modelName = null) {
      const now = new Date().toISOString();
      // 幂等:重复 id 走 ON CONFLICT DO NOTHING,静默跳过,不抛主键冲突。
      insert.run(id, null, modelName, now, now);
    },
    find(id) {
      const raw = select.get(id);
      if (raw === undefined) return undefined;
      const row = sessionRowSchema.parse(raw); // 形状不符在边界立即抛错,不把错数据漏给业务层
      return {
        id: row.id,
        ownerId: row.owner_id,
        modelName: row.model_name,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },
    touch(id) {
      update.run(new Date().toISOString(), id);
    },
    close() {
      db.close();
    },
  };
}
