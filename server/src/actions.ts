// 无限画布：节点式创作空间。文生图走 ctx.tool.generate_media（Muse 生图）；
// 图生图 / 文生视频 / 图生视频走 ctx.agent.spawnTask，由 Muse 的媒体生成能力
// 完成生成后回调 completeGeneration 把结果回填到节点。不接第三方生成 API。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { contracts } from "@space/privileged";
import * as schema from "./schema";

export const paramsSchema = z.object({
  ratio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]).default("9:16"),
  duration: z.number().int().min(3).max(30).default(5),
  resolution: z.enum(["720p", "1080p"]).default("720p"),
  mode: z.enum(["reference", "first_last"]).default("first_last"),
});
export type NodeParams = z.infer<typeof paramsSchema>;

const viewportSchema = z.object({
  x: z.number(),
  y: z.number(),
  scale: z.number().min(0.1).max(3),
});

const nodeInputSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(["text", "image", "video"]),
  x: z.number(),
  y: z.number(),
  w: z.number().min(180).max(640),
  title: z.string().max(80),
  prompt: z.string().max(4000),
  params: paramsSchema,
});

const boardOut = z.object({
  id: z.string(),
  title: z.string(),
  viewport: viewportSchema,
  updatedAt: z.string(),
});

const jobStageSchema = z.enum([
  "dispatched",
  "generating",
  "generated",
  "backfilled",
  "failed",
]);
export type JobStage = z.infer<typeof jobStageSchema>;

const jobOut = z.object({
  id: z.string(),
  nodeId: z.string(),
  kind: z.enum(["image", "video"]),
  status: z.enum(["pending", "done", "failed"]),
  stage: jobStageSchema,
  dispatchedAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  generatedAt: z.string().nullable(),
  backfilledAt: z.string().nullable(),
  stuckSuspectedAt: z.string().nullable(),
  // Discord 任务卡号；手动创作无卡号时为 null
  taskId: z.string().nullable(),
  resultPath: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
});
type JobRow = typeof schema.jobs.$inferSelect;
function jobToOut(j: JobRow): z.infer<typeof jobOut> {
  return {
    id: j.id,
    nodeId: j.nodeId,
    kind: j.kind,
    status: j.status,
    stage: j.stage,
    dispatchedAt: j.dispatchedAt?.toISOString() ?? null,
    startedAt: j.startedAt?.toISOString() ?? null,
    generatedAt: j.generatedAt?.toISOString() ?? null,
    backfilledAt: j.backfilledAt?.toISOString() ?? null,
    stuckSuspectedAt: j.stuckSuspectedAt?.toISOString() ?? null,
    taskId: j.cardTaskId,
    resultPath: j.resultPath,
    error: j.error,
    createdAt: j.createdAt.toISOString(),
  };
}

async function isLatestJobForNode(ctx: Ctx, job: JobRow): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const [latest] = await db
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(eq(schema.jobs.nodeId, job.nodeId))
    .orderBy(desc(schema.jobs.createdAt), desc(schema.jobs.id))
    .limit(1);
  return latest?.id === job.id;
}

async function findDedupedJob(
  ctx: Ctx,
  cardTaskId: string,
  nodeId: string,
): Promise<JobRow | null> {
  const db = ctx.db<typeof schema>();
  const [hit] = await db
    .select()
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.cardTaskId, cardTaskId),
        eq(schema.jobs.nodeId, nodeId),
        inArray(schema.jobs.status, ["pending", "done"]),
      ),
    )
    .orderBy(desc(schema.jobs.createdAt))
    .limit(1);
  return hit ?? null;
}

function dedupedReturn(hit: JobRow) {
  return {
    mode: hit.kind === "image" && !hit.taskId ? ("direct" as const) : ("task" as const),
    jobId: hit.id,
    deduped: true,
  };
}

function isUniqueViolation(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return /unique constraint|jobs_card_task_node_active_unique/i.test(message);
}

const nodeOut = z.object({
  id: z.string(),
  type: z.enum(["text", "image", "video"]),
  x: z.number(),
  y: z.number(),
  w: z.number(),
  title: z.string(),
  prompt: z.string(),
  params: paramsSchema,
  mediaUrl: z.string().nullable(),
  mediaContentType: z.string().nullable(),
  status: z.enum(["idle", "generating", "done", "failed"]),
  error: z.string().nullable(),
  // 该节点最近一次生成任务的阶段与时间；无任务时为 null
  job: jobOut.nullable(),
  updatedAt: z.string(),
});

function parseParams(raw: string): NodeParams {
  try {
    return paramsSchema.parse(JSON.parse(raw));
  } catch {
    return paramsSchema.parse({});
  }
}

function parseViewport(raw: string) {
  try {
    return viewportSchema.parse(JSON.parse(raw));
  } catch {
    return { x: 0, y: 0, scale: 1 };
  }
}

async function boardRow(ctx: Ctx, boardId: string) {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.boards).where(eq(schema.boards.id, boardId));
  if (!row) throw new Error("画布不存在，可能已被删除。");
  return row;
}

async function nodeRow(ctx: Ctx, nodeId: string) {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
  if (!row) throw new Error("节点不存在，可能已被删除。");
  return row;
}

function extOf(contentType: string): string {
  if (contentType.includes("png")) return "png";
  if (contentType.includes("webp")) return "webp";
  if (contentType.includes("gif")) return "gif";
  if (contentType.includes("mp4")) return "mp4";
  if (contentType.includes("webm")) return "webm";
  if (contentType.includes("quicktime")) return "mov";
  return "jpg";
}

const EXPORT_MAX_BYTES = 8 * 1024 * 1024;

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function exportFilename(title: string, type: string, nodeId: string, contentType: string): string {
  const base =
    title
      .replace(/[/\\:*?"<>|\s]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || `${type}-node`;
  return `${base}-${nodeId.slice(0, 8)}.${extOf(contentType)}`;
}

export const Actions = {
  listBoards: defineAction({
    description: "列出全部画布（按最近更新排序）。",
    request: z.object({}),
    response: z.object({ boards: z.array(boardOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.boards)
        .orderBy(desc(schema.boards.updatedAt));
      return {
        boards: rows.map((r) => ({
          id: r.id,
          title: r.title,
          viewport: parseViewport(r.viewport),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  createBoard: defineAction({
    description: "新建一块空白画布。",
    request: z.object({ title: z.string().trim().min(1).max(60).default("未命名画布") }),
    response: z.object({ board: boardOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const id = crypto.randomUUID();
      const now = new Date();
      await db.insert(schema.boards).values({
        id,
        title: args.title,
        viewport: JSON.stringify({ x: 0, y: 0, scale: 1 }),
        createdAt: now,
        updatedAt: now,
      });
      ctx.invalidateQueries();
      return {
        board: { id, title: args.title, viewport: { x: 0, y: 0, scale: 1 }, updatedAt: now.toISOString() },
      };
    },
  }),

  renameBoard: defineAction({
    description: "重命名画布。",
    request: z.object({ boardId: z.string(), title: z.string().trim().min(1).max(60) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await boardRow(ctx, args.boardId);
      await db
        .update(schema.boards)
        .set({ title: args.title, updatedAt: new Date() })
        .where(eq(schema.boards.id, args.boardId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteBoard: defineAction({
    description: "删除画布及其全部节点、连线与生成记录。",
    request: z.object({ boardId: z.string() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await boardRow(ctx, args.boardId);
      await db.delete(schema.generations).where(eq(schema.generations.boardId, args.boardId));
      await db.delete(schema.jobs).where(eq(schema.jobs.boardId, args.boardId));
      await db.delete(schema.edges).where(eq(schema.edges.boardId, args.boardId));
      await db.delete(schema.nodes).where(eq(schema.nodes.boardId, args.boardId));
      await db.delete(schema.boards).where(eq(schema.boards.id, args.boardId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getBoard: defineAction({
    description: "读取一块画布的节点、连线、生成历史与进行中的任务。",
    request: z.object({ boardId: z.string() }),
    response: z.object({
      board: boardOut,
      nodes: z.array(nodeOut),
      edges: z.array(
        z.object({ id: z.string(), fromNode: z.string(), toNode: z.string(), sort: z.number() }),
      ),
      generations: z.array(
        z.object({
          id: z.string(),
          nodeId: z.string(),
          url: z.string(),
          contentType: z.string(),
          prompt: z.string(),
          createdAt: z.string(),
        }),
      ),
      activeJobs: z.array(jobOut),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const board = await boardRow(ctx, args.boardId);
      const nodeRows = await db
        .select()
        .from(schema.nodes)
        .where(eq(schema.nodes.boardId, args.boardId))
        .orderBy(asc(schema.nodes.createdAt));
      const edgeRows = await db
        .select()
        .from(schema.edges)
        .where(eq(schema.edges.boardId, args.boardId))
        .orderBy(asc(schema.edges.sort), asc(schema.edges.createdAt));
      const genRows = await db
        .select()
        .from(schema.generations)
        .where(eq(schema.generations.boardId, args.boardId))
        .orderBy(desc(schema.generations.createdAt))
        .limit(240);
      const jobRows = await db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.boardId, args.boardId))
        .orderBy(desc(schema.jobs.createdAt))
        .limit(80);
      const latestJobByNode = new Map<string, JobRow>();
      for (const j of jobRows) {
        if (!latestJobByNode.has(j.nodeId)) latestJobByNode.set(j.nodeId, j);
      }

      const nodes = await Promise.all(
        nodeRows.map(async (r) => ({
          id: r.id,
          type: r.type,
          x: r.x,
          y: r.y,
          w: r.w,
          title: r.title,
          prompt: r.prompt,
          params: parseParams(r.params),
          mediaUrl: r.mediaBlobKey ? await ctx.blobs.getUrl(r.mediaBlobKey) : null,
          mediaContentType: r.mediaContentType,
          status: r.status,
          error: r.error,
          job: (() => {
            const j = latestJobByNode.get(r.id);
            return j ? jobToOut(j) : null;
          })(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      );
      const generations = await Promise.all(
        genRows.map(async (r) => ({
          id: r.id,
          nodeId: r.nodeId,
          url: await ctx.blobs.getUrl(r.blobKey),
          contentType: r.contentType,
          prompt: r.prompt,
          createdAt: r.createdAt.toISOString(),
        })),
      );
      return {
        board: {
          id: board.id,
          title: board.title,
          viewport: parseViewport(board.viewport),
          updatedAt: board.updatedAt.toISOString(),
        },
        nodes,
        edges: edgeRows.map((r) => ({ id: r.id, fromNode: r.fromNode, toNode: r.toNode, sort: r.sort })),
        generations,
        activeJobs: jobRows.filter((j) => j.status === "pending").map(jobToOut),
      };
    },
  }),

  saveCanvas: defineAction({
    description: "保存画布布局：节点位置/提示词/参数、连线与视口（不覆盖生成状态与媒体）。",
    request: z.object({
      boardId: z.string(),
      viewport: viewportSchema,
      nodes: z.array(nodeInputSchema).max(300),
      edges: z
        .array(
          z.object({
            id: z.string().min(1).max(64),
            fromNode: z.string().max(64),
            toNode: z.string().max(64),
            sort: z.number().int(),
          }),
        )
        .max(600),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await boardRow(ctx, args.boardId);
      const now = new Date();
      const existing = await db
        .select({ id: schema.nodes.id })
        .from(schema.nodes)
        .where(eq(schema.nodes.boardId, args.boardId));
      const keep = new Set(args.nodes.map((n) => n.id));
      const removed = existing.map((r) => r.id).filter((id) => !keep.has(id));
      if (removed.length) {
        await db.delete(schema.generations).where(inArray(schema.generations.nodeId, removed));
        await db.delete(schema.nodes).where(inArray(schema.nodes.id, removed));
      }
      for (const n of args.nodes) {
        await db
          .insert(schema.nodes)
          .values({
            id: n.id,
            boardId: args.boardId,
            type: n.type,
            x: n.x,
            y: n.y,
            w: n.w,
            title: n.title,
            prompt: n.prompt,
            params: JSON.stringify(n.params),
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.nodes.id,
            set: {
              x: n.x,
              y: n.y,
              w: n.w,
              title: n.title,
              prompt: n.prompt,
              params: JSON.stringify(n.params),
              updatedAt: now,
            },
          });
      }
      await db.delete(schema.edges).where(eq(schema.edges.boardId, args.boardId));
      const validEdges = args.edges.filter((e) => keep.has(e.fromNode) && keep.has(e.toNode));
      for (const e of validEdges) {
        await db.insert(schema.edges).values({
          id: e.id,
          boardId: args.boardId,
          fromNode: e.fromNode,
          toNode: e.toNode,
          sort: e.sort,
          createdAt: now,
        });
      }
      await db
        .update(schema.boards)
        .set({ viewport: JSON.stringify(args.viewport), updatedAt: now })
        .where(eq(schema.boards.id, args.boardId));
      return { ok: true };
    },
  }),

  uploadNodeImage: defineAction({
    description: "把用户上传的图片设为图片节点的当前媒体，并记入节点历史。",
    request: z.object({
      nodeId: z.string(),
      dataBase64: z.string().max(11_000_000),
      contentType: z.string().max(60),
    }),
    response: z.object({ ok: z.boolean(), mediaUrl: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await nodeRow(ctx, args.nodeId);
      if (!args.contentType.startsWith("image/")) throw new Error("只能上传图片文件。");
      const key = `uploads/${args.nodeId}-${Date.now()}.${extOf(args.contentType)}`;
      const bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      await ctx.blobs.put(key, bytes, { contentType: args.contentType });
      const now = new Date();
      await db
        .update(schema.nodes)
        .set({ mediaBlobKey: key, mediaContentType: args.contentType, status: "done", error: null, updatedAt: now })
        .where(eq(schema.nodes.id, args.nodeId));
      await db.insert(schema.generations).values({
        id: crypto.randomUUID(),
        boardId: node.boardId,
        nodeId: args.nodeId,
        blobKey: key,
        contentType: args.contentType,
        prompt: "（上传的图片）",
        params: node.params,
        createdAt: now,
      });
      ctx.invalidateQueries();
      return { ok: true, mediaUrl: await ctx.blobs.getUrl(key) };
    },
  }),

  generate: defineAction({
    description:
      "对图片/视频节点发起生成：文生图直接调用 Muse 生图；图生图、文生视频、图生视频派发 Muse 生成任务，完成后回填节点。带 Discord 任务卡号 taskId 时幂等：同一卡号+节点已有 pending/done 任务直接返回已有 jobId，不重复派发。",
    request: z.object({
      nodeId: z.string(),
      taskId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
      references: z
        .array(
          z.object({
            role: z.enum(["first", "last", "reference"]),
            dataBase64: z.string().max(2_600_000),
            contentType: z.string().max(60),
          }),
        )
        .max(6)
        .default([]),
    }),
    response: z.object({
      mode: z.enum(["direct", "task"]),
      jobId: z.string().nullable(),
      deduped: z.boolean(),
    }),
    privileged: [contracts.writeGenInputs],
    async handler(ctx, args) {
      const state: { started: boolean; jobId: string | null } = {
        started: false,
        jobId: null,
      };
      try {
        const db = ctx.db<typeof schema>();
        const node = await nodeRow(ctx, args.nodeId);
        if (node.type === "text") throw new Error("文字节点不能生成，请连到图片或视频节点。");
        // 幂等：同一任务卡+节点已有 pending/done job 直接返回，不重复派发烧额度
        if (args.taskId) {
          const hit = await findDedupedJob(ctx, args.taskId, args.nodeId);
          if (hit) return dedupedReturn(hit);
        }
        if (node.status === "generating") throw new Error("这个节点正在生成中，等它完成再试。");
        const params = parseParams(node.params);

        // 上游文字节点拼进提示词（即梦式：文字连入即作为描述）
        const inEdges = await db
          .select()
          .from(schema.edges)
          .where(eq(schema.edges.toNode, args.nodeId))
          .orderBy(asc(schema.edges.sort), asc(schema.edges.createdAt));
        const upstreamTexts: string[] = [];
        for (const e of inEdges) {
          const [up] = await db.select().from(schema.nodes).where(eq(schema.nodes.id, e.fromNode));
          if (up?.type === "text" && up.prompt.trim()) upstreamTexts.push(up.prompt.trim());
        }
        const prompt = [...upstreamTexts, node.prompt.trim()].filter(Boolean).join("\n");
        const refs = args.references;
        if (!prompt && refs.length === 0) {
          throw new Error("先写提示词，或连入一张参考图再生成。");
        }

        const now = new Date();
        await db
          .update(schema.nodes)
          .set({ status: "generating", error: null, updatedAt: now })
          .where(eq(schema.nodes.id, args.nodeId));
        state.started = true;
        ctx.invalidateQueries();

        // 文生图：Muse 生图能力直达（带任务卡号时也记 job，task_id 贯穿可查）
        if (node.type === "image" && refs.length === 0) {
          let directJobId: string | null = null;
          if (args.taskId) {
            directJobId = crypto.randomUUID();
            state.jobId = directJobId;
            try {
              await db.insert(schema.jobs).values({
                id: directJobId,
                boardId: node.boardId,
                nodeId: args.nodeId,
                kind: "image",
                status: "pending",
                stage: "generating",
                cardTaskId: args.taskId,
                dispatchedAt: now,
                startedAt: now,
                progressAt: now,
                createdAt: now,
                updatedAt: now,
              });
            } catch (e) {
              // 并发同 taskId：另一个已建 job 并在生成，撞唯一约束时
              // 重查已有 job 以 deduped 返回，不进失败 catch、不动节点状态
              if (isUniqueViolation(e)) {
                const hit = await findDedupedJob(ctx, args.taskId, args.nodeId);
                if (hit) return dedupedReturn(hit);
              }
              throw e;
            }
          }
          try {
            const orientation =
              params.ratio === "1:1"
                ? "square"
                : params.ratio === "9:16" || params.ratio === "3:4"
                  ? "portrait"
                  : "landscape";
            const media = await ctx.tool.generate_media(
              `${prompt}\n（画面比例 ${params.ratio}）`,
              { orientation },
            );
            const doneAt = new Date();
            await db
              .update(schema.nodes)
              .set({
                mediaBlobKey: media.blobKey,
                mediaContentType: media.contentType,
                status: "done",
                error: null,
                updatedAt: doneAt,
              })
              .where(eq(schema.nodes.id, args.nodeId));
            await db.insert(schema.generations).values({
              id: crypto.randomUUID(),
              boardId: node.boardId,
              nodeId: args.nodeId,
              blobKey: media.blobKey,
              contentType: media.contentType,
              prompt,
              params: JSON.stringify(params),
              createdAt: doneAt,
            });
            if (directJobId) {
              await db
                .update(schema.jobs)
                .set({
                  status: "done",
                  stage: "backfilled",
                  generatedAt: doneAt,
                  backfilledAt: doneAt,
                  progressAt: doneAt,
                  updatedAt: doneAt,
                })
                .where(eq(schema.jobs.id, directJobId));
            }
            ctx.invalidateQueries();
            return { mode: "direct" as const, jobId: directJobId, deduped: false };
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            if (directJobId) {
              await db
                .update(schema.jobs)
                .set({ status: "failed", stage: "failed", error: message, updatedAt: new Date() })
                .where(eq(schema.jobs.id, directJobId))
                .catch(() => undefined);
            }
            await db
              .update(schema.nodes)
              .set({ status: "failed", error: `Muse 生图失败：${message}`, updatedAt: new Date() })
              .where(eq(schema.nodes.id, args.nodeId));
            ctx.invalidateQueries();
            throw new Error(`Muse 生图失败：${message}`);
          }
        }

        // 图生图 / 文生视频 / 图生视频：派发 Muse 生成任务
        const jobId = crypto.randomUUID();
        state.jobId = jobId;
        const kind = node.type === "video" ? ("video" as const) : ("image" as const);
        try {
          await db.insert(schema.jobs).values({
            id: jobId,
            boardId: node.boardId,
            nodeId: args.nodeId,
            kind,
            status: "pending",
            stage: "dispatched",
            cardTaskId: args.taskId ?? null,
            progressAt: now,
            createdAt: now,
            updatedAt: now,
          });
        } catch (e) {
          // 并发同 taskId 撞部分唯一索引：重查已有 job 以 deduped 返回，
          // 不进外层失败 catch（否则会把正在生成的节点标 failed）
          if (args.taskId && isUniqueViolation(e)) {
            const hit = await findDedupedJob(ctx, args.taskId, args.nodeId);
            if (hit) return dedupedReturn(hit);
          }
          throw e;
        }

        // 参考图单写一个确定路径（主目录失败才退临时目录，见 privileged），
        // 任务消息只给这一个路径，agent 不用试探。
        let refPaths: string[] = [];
        if (refs.length) {
          const written = await ctx.executePrivileged(contracts.writeGenInputs, {
            jobId,
            files: refs.map((r) => ({
              dataBase64: r.dataBase64,
              ext: (extOf(r.contentType) === "png"
                ? "png"
                : extOf(r.contentType) === "webp"
                  ? "webp"
                  : "jpg") as "jpg" | "png" | "webp",
            })),
          });
          refPaths = written.paths;
        }

        const roleLabel = (role: string) =>
          role === "first" ? "首帧图" : role === "last" ? "尾帧图" : "参考图";
        const refLines = refs
          .map((r, i) => `- ${roleLabel(r.role)}：${refPaths[i] ?? ""}`)
          .join("\n");
        const modeLabel =
          kind === "image"
            ? "图生图"
            : refs.length === 0
              ? "文生视频"
              : params.mode === "first_last"
                ? "图生视频（首尾帧）"
                : "图生视频（全能参考）";
        const taskMessage = [
          `你是「无限画布」生成任务执行者。只做这一件事：用 Muse 自身媒体生成能力完成${modeLabel}并回填。不要读无关文件，不要给用户发消息，不接第三方服务。`,
          `jobId=${jobId} boardId=${node.boardId} nodeId=${args.nodeId} slug=wu-xian-hua-bu${args.taskId ? ` taskId=${args.taskId}（Discord 任务卡号）` : ""}`,
          `提示词：${prompt || "（无文字提示词，按参考图自然延展）"}`,
          `参数：比例 ${params.ratio}${kind === "video" ? `，时长约 ${params.duration} 秒，分辨率 ${params.resolution}` : ""}`,
          refs.length ? `参考文件：\n${refLines}` : `参考文件：无`,
          `步骤（按顺序，不要重试生成）：`,
          `1. 先调 action=reportJobStage，args={"jobId":"${jobId}","stage":"generating"} 标记开始（一次调用，不要等回复内容）${args.taskId ? `，并执行 python3 ~/workspace/discord-agent-repo/scripts/task.py progress ${args.taskId} 已提交生成 同步云端（失败不阻塞生成）` : ""}，随即生成。`,
          kind === "video"
            ? `2. 立刻调 media.generate_video：提示词/比例/时长写进 task，参考图路径放进 files（首帧作第一帧，尾帧说明为结尾画面，全能参考说明为人物/场景参考）。`
            : `2. 立刻调 media.image_gen：参考图放进 images，提示词写清改什么、保留什么，比例 ${params.ratio}。`,
          `3. 拿到结果文件后直接回填，不要压缩（仅当文件 >8MB 时才用 ffmpeg 压到 8MB 内，保持比例时长，并以压缩后文件为结果）：action=completeGeneration，args={"jobId":"${jobId}","mediaBase64":{"$file":"<结果文件绝对路径>"},"contentType":"${kind === "video" ? "video/mp4" : "image/jpeg"}","resultPath":"<同一结果文件绝对路径>"}（contentType 按实际文件改）。resultPath 会记在 job 上，之后发 Discord 直接用这个路径，不要再 exportNodeMedia 取 base64（那只是兜底）。${args.taskId ? `回填成功后执行 python3 ~/workspace/discord-agent-repo/scripts/task.py progress ${args.taskId} 生成完成 同步云端。` : ""}`,
          `4. 生成失败（额度/拦截/超时）立刻调 action=failGeneration，args={"jobId":"${jobId}","error":"<具体原因>"}${args.taskId ? `，随后执行 python3 ~/workspace/discord-agent-repo/scripts/task.py return ${args.taskId} <原因码> <说明> 同步云端` : ""}，不重试、不占位、不拿旧文件冒充。`,
        ].join("\n");

        const sent = await ctx.agent.spawnTask(taskMessage, {
          expectsAction: "completeGeneration",
          dedupeKey: jobId,
        });
        if (!sent.ok) {
          await db
            .update(schema.jobs)
            .set({ status: "failed", stage: "failed", error: sent.error, updatedAt: new Date() })
            .where(eq(schema.jobs.id, jobId));
          await db
            .update(schema.nodes)
            .set({ status: "failed", error: `派发 Muse 生成任务失败：${sent.error}`, updatedAt: new Date() })
            .where(eq(schema.nodes.id, args.nodeId));
          ctx.invalidateQueries();
          throw new Error(`派发 Muse 生成任务失败：${sent.error}`);
        }
        await db
          .update(schema.jobs)
          .set({ taskId: sent.taskId, dispatchedAt: new Date(), progressAt: new Date(), updatedAt: new Date() })
          .where(eq(schema.jobs.id, jobId));
        ctx.invalidateQueries();
        return { mode: "task" as const, jobId, deduped: false };
      } catch (e) {
        // 全程兜底：只要已经把节点置为 generating，任何失败都必须把节点
        // （和已建的 job）标 failed 并记录原因，绝不卡在 generating。
        const message = e instanceof Error ? e.message : String(e);
        if (state.started) {
          const db = ctx.db<typeof schema>();
          const [current] = await db
            .select()
            .from(schema.nodes)
            .where(eq(schema.nodes.id, args.nodeId))
            .catch(() => []);
          if (current?.status === "generating") {
            await db
              .update(schema.nodes)
              .set({ status: "failed", error: message, updatedAt: new Date() })
              .where(eq(schema.nodes.id, args.nodeId))
              .catch(() => undefined);
          }
          if (state.jobId) {
            const [job] = await db
              .select()
              .from(schema.jobs)
              .where(eq(schema.jobs.id, state.jobId))
              .catch(() => []);
            // 只标仍 pending 的 job：已回填 done 的不回退成 failed
            if (job?.status === "pending") {
              await db
                .update(schema.jobs)
                .set({ status: "failed", stage: "failed", error: message, updatedAt: new Date() })
                .where(eq(schema.jobs.id, state.jobId))
                .catch(() => undefined);
            }
          }
          ctx.invalidateQueries();
        }
        throw e instanceof Error ? e : new Error(message);
      }
    },
  }),

  reportJobStage: defineAction({
    description:
      "生成任务阶段回报：agent 开始生成时报 generating、生成完成待回填时可报 generated（可带 resultPath），节点据此显示卡在哪一步。",
    request: z.object({
      jobId: z.string(),
      stage: z.enum(["generating", "generated"]),
      resultPath: z.string().max(1024).optional(),
    }),
    response: z.object({ ok: z.boolean(), stage: jobStageSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) throw new Error("任务不存在。");
      if (job.status !== "pending") return { ok: true, stage: job.stage };
      const now = new Date();
      // 阶段只前进不后退：已 generated 的不再退回 generating
      if (job.stage === "generated" && args.stage === "generating") {
        return { ok: true, stage: job.stage };
      }
      await db
        .update(schema.jobs)
        .set({
          stage: args.stage,
          startedAt: job.startedAt ?? (args.stage === "generating" ? now : job.startedAt),
          generatedAt: args.stage === "generated" ? (job.generatedAt ?? now) : job.generatedAt,
          resultPath: args.resultPath ?? job.resultPath,
          stuckSuspectedAt: null,
          progressAt: now,
          updatedAt: now,
        })
        .where(eq(schema.jobs.id, args.jobId));
      ctx.invalidateQueries();
      return { ok: true, stage: args.stage };
    },
  }),

  getJobStatus: defineAction({
    description:
      "查生成任务阶段与结果路径：传 jobId 查该任务，传 taskId 按 Discord 任务卡号查，只传 nodeId 查该节点最近一次任务；done 时 resultPath 可直接拿去发 Discord，不必 export。",
    request: z.object({
      jobId: z.string().min(1).max(64).optional(),
      taskId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
      nodeId: z.string().min(1).max(64).optional(),
    }),
    response: z.object({ job: jobOut }),
    async handler(ctx, args) {
      if (!args.jobId && !args.taskId && !args.nodeId) {
        throw new Error("请提供 jobId、taskId 或 nodeId。");
      }
      const db = ctx.db<typeof schema>();
      let job: JobRow | undefined;
      if (args.jobId) {
        [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      } else if (args.taskId) {
        [job] = await db
          .select()
          .from(schema.jobs)
          .where(eq(schema.jobs.cardTaskId, args.taskId))
          .orderBy(desc(schema.jobs.createdAt))
          .limit(1);
      } else {
        [job] = await db
          .select()
          .from(schema.jobs)
          .where(eq(schema.jobs.nodeId, args.nodeId ?? ""))
          .orderBy(desc(schema.jobs.createdAt))
          .limit(1);
      }
      if (!job) throw new Error("没有找到生成任务。");
      return { job: jobToOut(job) };
    },
  }),

  completeGeneration: defineAction({
    description:
      "Muse 生成任务完成后的回填入口：把生成的图片/视频存入节点并记入历史，同时记录 resultPath 供直接取文件发送。",
    request: z.object({
      jobId: z.string(),
      mediaBase64: z.string().max(12_000_000),
      contentType: z.string().max(60),
      resultPath: z.string().max(1024).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      jobId: z.string(),
      nodeId: z.string(),
      boardId: z.string(),
      stage: jobStageSchema,
      resultPath: z.string().nullable(),
      generatedAt: z.string().nullable(),
      backfilledAt: z.string().nullable(),
      // false = 旧 job 迟到回填：只记 job 与历史，不覆盖节点新结果
      appliedToNode: z.boolean(),
    }),
    privileged: [contracts.removeGenInputs],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) throw new Error("任务不存在。");
      if (job.status === "done") {
        // 幂等：重复回填不覆盖媒体，只补记此前缺失的 resultPath
        if (args.resultPath && !job.resultPath) {
          await db
            .update(schema.jobs)
            .set({ resultPath: args.resultPath, updatedAt: new Date() })
            .where(eq(schema.jobs.id, args.jobId));
          job.resultPath = args.resultPath;
          ctx.invalidateQueries();
        }
        return {
          ok: true,
          jobId: job.id,
          nodeId: job.nodeId,
          boardId: job.boardId,
          stage: job.stage,
          resultPath: job.resultPath,
          generatedAt: job.generatedAt?.toISOString() ?? null,
          backfilledAt: job.backfilledAt?.toISOString() ?? null,
          appliedToNode: await isLatestJobForNode(ctx, job),
        };
      }
      const node = await nodeRow(ctx, job.nodeId);
      const key = `generations/${args.jobId}.${extOf(args.contentType)}`;
      const bytes = Uint8Array.from(atob(args.mediaBase64), (c) => c.charCodeAt(0));
      if (bytes.length === 0) throw new Error("回填的媒体文件为空。");
      await ctx.blobs.put(key, bytes, { contentType: args.contentType });
      const now = new Date();
      // 旧 job 迟到回填不覆盖节点新结果：只有节点最新 job 才动节点，
      // 旧的只记 job 状态与生成历史。
      const appliedToNode = await isLatestJobForNode(ctx, job);
      if (appliedToNode) {
        await db
          .update(schema.nodes)
          .set({
            mediaBlobKey: key,
            mediaContentType: args.contentType,
            status: "done",
            error: null,
            updatedAt: now,
          })
          .where(eq(schema.nodes.id, job.nodeId));
      }
      const generatedAt = job.generatedAt ?? now;
      await db
        .update(schema.jobs)
        .set({
          status: "done",
          stage: "backfilled",
          generatedAt,
          backfilledAt: now,
          stuckSuspectedAt: null,
          resultPath: args.resultPath ?? job.resultPath,
          error: null,
          updatedAt: now,
        })
        .where(eq(schema.jobs.id, args.jobId));
      const [existingGen] = await db
        .select({ id: schema.generations.id })
        .from(schema.generations)
        .where(eq(schema.generations.blobKey, key))
        .limit(1);
      if (!existingGen) {
        await db.insert(schema.generations).values({
          id: crypto.randomUUID(),
          boardId: job.boardId,
          nodeId: job.nodeId,
          blobKey: key,
          contentType: args.contentType,
          prompt: node.prompt,
          params: node.params,
          createdAt: now,
        });
      }
      await ctx
        .executePrivileged(contracts.removeGenInputs, { jobId: args.jobId })
        .catch(() => undefined);
      ctx.invalidateQueries();
      return {
        ok: true,
        jobId: job.id,
        nodeId: job.nodeId,
        boardId: job.boardId,
        stage: "backfilled" as const,
        resultPath: args.resultPath ?? job.resultPath,
        generatedAt: generatedAt.toISOString(),
        backfilledAt: now.toISOString(),
        appliedToNode,
      };
    },
  }),

  failGeneration: defineAction({
    description: "Muse 生成任务失败时的回填入口：把失败原因写到节点上。",
    request: z.object({ jobId: z.string(), error: z.string().max(600) }),
    response: z.object({ ok: z.boolean(), appliedToNode: z.boolean() }),
    privileged: [contracts.removeGenInputs],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) throw new Error("任务不存在。");
      if (job.status === "done") return { ok: true, appliedToNode: false };
      const now = new Date();
      await db
        .update(schema.jobs)
        .set({ status: "failed", stage: "failed", stuckSuspectedAt: null, error: args.error, updatedAt: now })
        .where(eq(schema.jobs.id, args.jobId));
      // 旧 job 迟到失败不打掉节点上正在生成/已完成的新结果
      const appliedToNode = await isLatestJobForNode(ctx, job);
      if (appliedToNode) {
        await db
          .update(schema.nodes)
          .set({ status: "failed", error: args.error, updatedAt: now })
          .where(eq(schema.nodes.id, job.nodeId));
      }
      await ctx
        .executePrivileged(contracts.removeGenInputs, { jobId: args.jobId })
        .catch(() => undefined);
      ctx.invalidateQueries();
      return { ok: true, appliedToNode };
    },
  }),

  checkJobs: defineAction({
    description:
      "核对进行中的生成任务：只查 pending；超 30 分钟无阶段进展只标疑似卡住不标失败（与 8 分钟提醒/30 分钟租约对齐，不误杀慢生成）；任务已结束却未回填的宽限 10 分钟后才标失败。",
    request: z.object({ boardId: z.string() }),
    response: z.object({ ok: z.boolean(), changed: z.number(), suspectedStuck: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let changed = 0;
      let suspectedStuck = 0;
      const nowMs = Date.now();
      // 只查 pending，不再全表扫 job 与节点
      const pending = await db
        .select()
        .from(schema.jobs)
        .where(and(eq(schema.jobs.boardId, args.boardId), eq(schema.jobs.status, "pending")));
      for (const job of pending) {
        const ageMs = nowMs - job.createdAt.getTime();
        if (!job.taskId) {
          // 派发中途失败会留下无 taskId 的 pending job；超 2 分钟视为派发失败
          if (ageMs > 2 * 60 * 1000) {
            await markJobFailed(
              ctx,
              job.id,
              job.nodeId,
              "生成任务派发未完成（无任务ID）超过 2 分钟，已标记失败，可重试。",
            );
            changed++;
          }
          continue;
        }
        const status = await ctx.agent.status(job.taskId).catch(() => null);
        if (status?.status === "failed") {
          await markJobFailed(
            ctx,
            job.id,
            job.nodeId,
            `Muse 生成任务失败：${status.failureReason ?? status.statusMessage ?? "未知原因"}`,
          );
          changed++;
          continue;
        }
        if (status?.status === "completed") {
          // 任务已结束但未回填：从首次发现 completed 起宽限 10 分钟，
          // 慢生成刚结束、正在压缩/回填的不误杀；宽限过后仍无回填才标失败。
          if (!job.completedSeenAt) {
            await db
              .update(schema.jobs)
              .set({ completedSeenAt: new Date(nowMs), updatedAt: new Date(nowMs) })
              .where(eq(schema.jobs.id, job.id));
            changed++;
          } else if (nowMs - job.completedSeenAt.getTime() > 10 * 60 * 1000) {
            await markJobFailed(
              ctx,
              job.id,
              job.nodeId,
              "Muse 任务已结束超过 10 分钟仍未回填生成结果，可重试。",
            );
            changed++;
          }
          continue;
        }
        // queued/running 或状态查不到：补记开始时间（agent 没回报阶段时）
        if (status?.status === "running" && !job.startedAt) {
          await db
            .update(schema.jobs)
            .set({
              stage: job.stage === "dispatched" ? "generating" : job.stage,
              startedAt: new Date(nowMs),
              // 排队很久才开始跑：补记开始时同步续进展，避免按派发时间误标疑似卡住
              progressAt: new Date(nowMs),
              updatedAt: new Date(nowMs),
            })
            .where(eq(schema.jobs.id, job.id));
          job.startedAt = new Date(nowMs);
          if (job.stage === "dispatched") job.stage = "generating";
          changed++;
        }
        // 超 30 分钟无阶段进展：只标疑似卡住（节点可见），不标失败、
        // 不释放节点——正常慢生成（实测最长 33 分钟交片）不误杀，
        // 是否换人由外部 30 分钟租约决定。阶段一有进展即清标记。
        const lastProgressMs = Math.max(
          job.progressAt?.getTime() ?? 0,
          job.dispatchedAt?.getTime() ?? 0,
          job.startedAt?.getTime() ?? 0,
          job.generatedAt?.getTime() ?? 0,
          job.createdAt.getTime(),
        );
        if (nowMs - lastProgressMs > 30 * 60 * 1000) {
          suspectedStuck++;
          if (!job.stuckSuspectedAt) {
            await db
              .update(schema.jobs)
              .set({ stuckSuspectedAt: new Date(nowMs), updatedAt: new Date(nowMs) })
              .where(eq(schema.jobs.id, job.id));
            changed++;
          }
        } else if (job.stuckSuspectedAt) {
          await db
            .update(schema.jobs)
            .set({ stuckSuspectedAt: null, updatedAt: new Date(nowMs) })
            .where(eq(schema.jobs.id, job.id));
          changed++;
        }
      }
      // 直达文生图没有 job：只查 generating 节点，超 10 分钟无返回标失败
      const pendingNodeIds = new Set(pending.map((j) => j.nodeId));
      const generatingNodes = await db
        .select()
        .from(schema.nodes)
        .where(
          and(eq(schema.nodes.boardId, args.boardId), eq(schema.nodes.status, "generating")),
        );
      for (const n of generatingNodes) {
        if (!pendingNodeIds.has(n.id) && nowMs - n.updatedAt.getTime() > 10 * 60 * 1000) {
          await db
            .update(schema.nodes)
            .set({ status: "failed", error: "生成超过 10 分钟未返回，可重试。", updatedAt: new Date() })
            .where(eq(schema.nodes.id, n.id));
          changed++;
        }
      }
      if (changed) ctx.invalidateQueries();
      return { ok: true, changed, suspectedStuck };
    },
  }),

  restoreGeneration: defineAction({
    description: "把节点历史里的某次生成结果恢复为节点当前媒体。",
    request: z.object({ generationId: z.string() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [gen] = await db
        .select()
        .from(schema.generations)
        .where(eq(schema.generations.id, args.generationId));
      if (!gen) throw new Error("这条历史记录不存在。");
      await db
        .update(schema.nodes)
        .set({
          mediaBlobKey: gen.blobKey,
          mediaContentType: gen.contentType,
          status: "done",
          error: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, gen.nodeId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  exportNodeMedia: defineAction({
    description:
      "导出节点当前媒体文件为 base64（兜底）：优先用 getJobStatus 的 resultPath 直接取文件发送；传 nodeId 导出该节点，只传 boardId 时导出该画布最近完成的有媒体节点；返回 dataBase64、contentType、filename 与 resultPath，默认上限 8MB，超限报错。",
    request: z.object({
      nodeId: z.string().min(1).max(64).optional(),
      boardId: z.string().min(1).max(64).optional(),
      maxBytes: z.number().int().min(1024).max(EXPORT_MAX_BYTES).default(EXPORT_MAX_BYTES),
    }),
    response: z.object({
      nodeId: z.string(),
      boardId: z.string(),
      nodeType: z.enum(["text", "image", "video"]),
      title: z.string(),
      filename: z.string(),
      contentType: z.string(),
      byteLength: z.number(),
      dataBase64: z.string(),
      resultPath: z.string().nullable(),
      updatedAt: z.string(),
    }),
    privileged: [contracts.readBlobBytes],
    async handler(ctx, args) {
      if (!args.nodeId && !args.boardId) {
        throw new Error("请提供 nodeId（导出指定节点）或 boardId（导出画布最近完成的媒体节点）。");
      }
      const db = ctx.db<typeof schema>();
      let node: typeof schema.nodes.$inferSelect;
      if (args.nodeId) {
        node = await nodeRow(ctx, args.nodeId);
        if (args.boardId && node.boardId !== args.boardId) {
          throw new Error("这个节点不在所给画布上，请核对 nodeId 与 boardId。");
        }
      } else {
        const boardId = args.boardId ?? "";
        await boardRow(ctx, boardId);
        const rows = await db
          .select()
          .from(schema.nodes)
          .where(eq(schema.nodes.boardId, boardId));
        const withMedia = rows
          .filter((r) => r.mediaBlobKey)
          .sort((a, b) => {
            const doneRank = (r: typeof a) => (r.status === "done" ? 0 : 1);
            return (
              doneRank(a) - doneRank(b) ||
              b.updatedAt.getTime() - a.updatedAt.getTime()
            );
          });
        const picked = withMedia[0];
        if (!picked) throw new Error("这块画布上还没有带媒体的节点，无文件可导出。");
        node = picked;
      }
      if (!node.mediaBlobKey) {
        throw new Error(
          node.status === "generating"
            ? "这个节点还在生成中，等它完成后再导出。"
            : "这个节点还没有媒体文件（未生成或未上传），无文件可导出。",
        );
      }
      const meta = await ctx.blobs.head(node.mediaBlobKey).catch(() => null);
      if (!meta) throw new Error("节点媒体文件不存在，可能已被清理，无法导出。");
      const sizeBytes = meta.sizeBytes || meta.size;
      if (sizeBytes > args.maxBytes) {
        throw new Error(
          `文件 ${fmtBytes(sizeBytes)} 超过导出上限 ${fmtBytes(args.maxBytes)}，未导出。`,
        );
      }
      const contentType = node.mediaContentType || meta.contentType || "application/octet-stream";

      // getUrl 若给出绝对地址就直接取字节；相对路径（本地运行时）走特权读盘。
      let dataBase64: string | null = null;
      let byteLength = 0;
      const url = await ctx.blobs.getUrl(node.mediaBlobKey).catch(() => "");
      if (/^https?:\/\//.test(url)) {
        const resp = await fetch(url).catch(() => null);
        if (resp?.ok) {
          const bytes = new Uint8Array(await resp.arrayBuffer());
          if (bytes.length > args.maxBytes) {
            throw new Error(
              `文件 ${fmtBytes(bytes.length)} 超过导出上限 ${fmtBytes(args.maxBytes)}，未导出。`,
            );
          }
          dataBase64 = bytesToBase64(bytes);
          byteLength = bytes.length;
        }
      }
      if (dataBase64 === null) {
        const read = await ctx.executePrivileged(contracts.readBlobBytes, {
          spaceDir: ctx.spaceDir,
          slug: ctx.slug,
          key: node.mediaBlobKey,
          etag: meta.etag ?? "",
          sizeBytes,
          maxBytes: args.maxBytes,
        });
        dataBase64 = read.dataBase64;
        byteLength = read.byteLength;
      }
      if (!dataBase64 || byteLength === 0) throw new Error("导出的文件为空，未导出。");
      const [latestJob] = await db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.nodeId, node.id))
        .orderBy(desc(schema.jobs.createdAt))
        .limit(1);
      return {
        nodeId: node.id,
        boardId: node.boardId,
        nodeType: node.type,
        title: node.title,
        filename: exportFilename(node.title, node.type, node.id, contentType),
        contentType,
        byteLength,
        dataBase64,
        // resultPath 只在最新 job 与当前节点媒体对应时返回（恢复过历史版本
        // 时路径与当前媒体对不上，返回 null 免误导；导出字节本身不受影响）
        resultPath:
          latestJob?.status === "done" &&
          node.mediaBlobKey?.startsWith(`generations/${latestJob.id}.`)
            ? latestJob.resultPath
            : null,
        updatedAt: node.updatedAt.toISOString(),
      };
    },
  }),
} satisfies ActionsModule;

async function markJobFailed(ctx: Ctx, jobId: string, nodeId: string, error: string) {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .update(schema.jobs)
    .set({ status: "failed", stage: "failed", stuckSuspectedAt: null, error, updatedAt: now })
    .where(eq(schema.jobs.id, jobId));
  await db
    .update(schema.nodes)
    .set({ status: "failed", error, updatedAt: now })
    .where(eq(schema.nodes.id, nodeId));
}
