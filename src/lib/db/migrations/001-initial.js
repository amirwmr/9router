// Initial schema bootstrap. For fresh DB this creates all tables/indexes.
// For existing DB at version 0 (legacy unstamped), it's idempotent (IF NOT EXISTS).
import { TABLES, buildCreateTableSql } from "../schema.js";
import { eachSerial } from "../helpers/serial.js";

const migration = {
  version: 1,
  name: "initial",
  async up(db) {
    await eachSerial(Object.entries(TABLES), async ([name, def]) => {
      await db.exec(buildCreateTableSql(name, def));
      await eachSerial(def.indexes || [], (idx) => db.exec(idx));
    });
  },
};

export default migration;
