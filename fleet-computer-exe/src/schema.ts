import { currentSchemaModuleFromDrizzleTables } from "@outer/effect-drizzle-sqlite/current-schema"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"

export const exeHosts = sqliteTable("exe_infrastructure_hosts", {
  hostId: text("host_id").primaryKey(),
  name: text("name").notNull().unique(),
  specificationDigest: text("specification_digest").notNull(),
  recordJson: text("record_json").notNull(),
  labelsJson: text("labels_json").notNull(),
  status: text("status").notNull(),
})

export const exeHostReceipts = sqliteTable("exe_infrastructure_host_receipts", {
  opId: text("op_id").primaryKey(),
  inputDigest: text("input_digest").notNull(),
  receiptJson: text("receipt_json").notNull(),
})

export const exeHostSchema = currentSchemaModuleFromDrizzleTables({
  id: "exe.infrastructure-hosts",
  owner: "@outer/plugin-fleet-computer-exe",
  tables: [exeHosts, exeHostReceipts],
})
