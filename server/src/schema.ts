import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

const ts = (name: string) =>
  integer(name, { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date());

export const boards = sqliteTable("boards", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  viewport: text("viewport").notNull().default('{"x":0,"y":0,"scale":1}'),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
});

export const nodes = sqliteTable("nodes", {
  id: text("id").primaryKey(),
  boardId: text("board_id").notNull(),
  type: text("type", { enum: ["text", "image", "video"] }).notNull(),
  x: real("x").notNull().default(0),
  y: real("y").notNull().default(0),
  w: real("w").notNull().default(260),
  title: text("title").notNull().default(""),
  prompt: text("prompt").notNull().default(""),
  params: text("params").notNull().default("{}"),
  mediaBlobKey: text("media_blob_key"),
  mediaContentType: text("media_content_type"),
  status: text("status", { enum: ["idle", "generating", "done", "failed"] })
    .notNull()
    .default("idle"),
  error: text("error"),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
});

export const edges = sqliteTable("edges", {
  id: text("id").primaryKey(),
  boardId: text("board_id").notNull(),
  fromNode: text("from_node").notNull(),
  toNode: text("to_node").notNull(),
  sort: integer("sort").notNull().default(0),
  createdAt: ts("created_at"),
});

export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  boardId: text("board_id").notNull(),
  nodeId: text("node_id").notNull(),
  kind: text("kind", { enum: ["image", "video"] }).notNull(),
  status: text("status", { enum: ["pending", "done", "failed"] })
    .notNull()
    .default("pending"),
  taskId: text("task_id"),
  error: text("error"),
  createdAt: ts("created_at"),
  updatedAt: ts("updated_at"),
});

export const generations = sqliteTable("generations", {
  id: text("id").primaryKey(),
  boardId: text("board_id").notNull(),
  nodeId: text("node_id").notNull(),
  blobKey: text("blob_key").notNull(),
  contentType: text("content_type").notNull(),
  prompt: text("prompt").notNull().default(""),
  params: text("params").notNull().default("{}"),
  createdAt: ts("created_at"),
});
