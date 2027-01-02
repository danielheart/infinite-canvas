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
  // 阶段：dispatched 已派发 / generating agent 已开始生成 /
  // generated 已生成待回填 / backfilled 已回填 / failed 失败。
  // 各阶段时间单独记，节点上能看到卡在哪一步；疑似卡住只标记不标失败。
  stage: text("stage", {
    enum: ["dispatched", "generating", "generated", "backfilled", "failed"],
  })
    .notNull()
    .default("dispatched"),
  dispatchedAt: integer("dispatched_at", { mode: "timestamp_ms" }),
  startedAt: integer("started_at", { mode: "timestamp_ms" }),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }),
  backfilledAt: integer("backfilled_at", { mode: "timestamp_ms" }),
  completedSeenAt: integer("completed_seen_at", { mode: "timestamp_ms" }),
  stuckSuspectedAt: integer("stuck_suspected_at", { mode: "timestamp_ms" }),
  // 最近一次阶段进展（派发/阶段回报/生成完成）：疑似卡住以它为准，
  // 阶段回报即续期；checkJobs 自己的标记不更新它，避免自激振荡。
  progressAt: integer("progress_at", { mode: "timestamp_ms" }),
  // 生成结果文件的本地路径：伙伴直接拿路径发 Discord，
  // 不必再 exportNodeMedia 把同一文件 base64 取一遍。
  resultPath: text("result_path"),
  taskId: text("task_id"),
  // Discord 任务卡号（与上面 agent spawn 的 task_id 区分）：task_id 贯穿
  // 任务卡→画布→云端，同一卡号+节点 pending/done 唯一（迁移 0005 部分
  // 唯一索引），重复 generate 直接返回已有 job，不重复烧额度；失败后可重试。
  cardTaskId: text("card_task_id"),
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
