import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

interface SessionRow {
  id: string;
  owner_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionRecord {
  id: string;
  ownerId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRegistry {
  create(id: string): void;
  find(id: string): SessionRecord | undefined;
  touch(id: string): void;
  close(): void;
}

export function createSessionRegistry(
  databasePath: string = resolve(root, "server-data", "registry.sqlite"),
): SessionRegistry {
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id         TEXT PRIMARY KEY,
      owner_id   TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    "INSERT INTO sessions (id, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
  );
  const select = db.prepare(
    "SELECT id, owner_id, created_at, updated_at FROM sessions WHERE id = ?",
  );
  const update = db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?");

  return {
    create(id) {
      const now = new Date().toISOString();
      insert.run(id, null, now, now);
    },
    find(id) {
      const row = select.get(id) as SessionRow | undefined;
      if (row === undefined) return undefined;
      return {
        id: row.id,
        ownerId: row.owner_id,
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
