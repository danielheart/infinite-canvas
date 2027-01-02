// 参考图落盘 + 生成文件导出读字节（特权进程有文件系统访问权）。
//
// 落盘：图生图/图生视频要把上游图片交给 Muse 生成任务作文件引用，客户端把
// 图片 base64 送入 action，这里写到 ~/workspace/wu-xian-hua-bu-gen-inputs/
// <jobId>/（可写目录；Space 目录在运行时是只读的，写 ts-spaces 下报 EROFS，
// 这是带参考图派发卡 generating 的根源）。同时双写一份到系统临时目录
// tmpdir/wu-xian-hua-bu-gen-inputs/<jobId>/ 作备用：主目录写失败时退临时
// 目录，特权进程与生成任务文件系统命名空间不互通时任务也能找到一份。任务
// 消息里主/备两个路径都给，哪个存在用哪个。任一处写成功即视为落盘成功，
// 两处都失败才抛错，由 generate 的统一 try/catch 把 job 与节点标 failed。
//
// 导出：ctx.blobs 只有 put/getUrl/head/list，没有读字节的接口，getUrl 给的
// 是相对路径、服务端 fetch 不了。exportNodeMedia 因此把 blob 的 etag/大小
// 交给这里，按内容哈希在 blobs/objects 下定位文件读回 base64，agent 才能把
// 生成的图片/视频取回发到 Discord 等处。
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const PRIMARY_ROOT = join(homedir(), "workspace", "wu-xian-hua-bu-gen-inputs");
const FALLBACK_ROOT = join(tmpdir(), "wu-xian-hua-bu-gen-inputs");
// 旧版备用目录，只在清理时顺带删，不再写入。
const LEGACY_ROOT = join(homedir(), "workspace", ".canvas-gen-inputs");

export const contracts = definePrivilegedContracts({
  writeGenInputs: {
    request: z.object({
      jobId: z.string().regex(/^[a-zA-Z0-9-]{8,64}$/),
      files: z
        .array(
          z.object({
            dataBase64: z.string().max(2_600_000),
            ext: z.enum(["jpg", "png", "webp"]),
          }),
        )
        .max(6),
    }),
    response: z.object({
      paths: z.array(z.string()),
      fallbackPaths: z.array(z.string()),
    }),
    timeoutMs: 60_000,
  },
  removeGenInputs: {
    request: z.object({ jobId: z.string().regex(/^[a-zA-Z0-9-]{8,64}$/) }),
    response: z.object({ ok: z.boolean() }),
    timeoutMs: 30_000,
  },
  readBlobBytes: {
    request: z.object({
      spaceDir: z.string().max(512),
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
      key: z.string().min(1).max(256),
      etag: z.string().max(128),
      sizeBytes: z.number().int().min(0),
      maxBytes: z.number().int().min(1).max(8 * 1024 * 1024),
    }),
    response: z.object({
      dataBase64: z.string().max(12_000_000),
      byteLength: z.number().int().min(0),
    }),
    timeoutMs: 60_000,
  },
});

async function writeTo(
  root: string,
  jobId: string,
  files: { dataBase64: string; ext: "jpg" | "png" | "webp" }[],
): Promise<string[]> {
  const dir = join(root, jobId);
  await mkdir(dir, { recursive: true });
  const paths: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file) continue;
    const path = join(dir, `ref-${i}.${file.ext}`);
    await writeFile(path, Buffer.from(file.dataBase64, "base64"));
    paths.push(path);
  }
  return paths;
}

function reasonOf(result: PromiseSettledResult<string[]>): string {
  if (result.status === "fulfilled") return "";
  return result.reason instanceof Error ? result.reason.message : String(result.reason);
}

async function readIfSize(path: string, sizeBytes: number): Promise<Buffer | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    if (sizeBytes > 0 && info.size !== sizeBytes) return null;
    return await readFile(path);
  } catch {
    return null;
  }
}

export const handlers = definePrivilegedHandlers(contracts, {
  async writeGenInputs(args) {
    const [primaryResult, fallbackResult] = await Promise.allSettled([
      writeTo(PRIMARY_ROOT, args.jobId, args.files),
      writeTo(FALLBACK_ROOT, args.jobId, args.files),
    ]);
    const paths = primaryResult.status === "fulfilled" ? primaryResult.value : [];
    const fallbackPaths = fallbackResult.status === "fulfilled" ? fallbackResult.value : [];
    if (paths.length === 0 && fallbackPaths.length === 0) {
      throw new Error(
        `参考图落盘失败（主目录 ${PRIMARY_ROOT} 与临时目录 ${FALLBACK_ROOT} 都写不了）：` +
          `${reasonOf(primaryResult)}；${reasonOf(fallbackResult)}`,
      );
    }
    // 主目录写失败但临时目录成功时，把临时路径提升为主路径，保证调用方总有可用路径
    return paths.length
      ? { paths, fallbackPaths }
      : { paths: fallbackPaths, fallbackPaths: [] };
  },
  async removeGenInputs(args) {
    await Promise.allSettled([
      rm(join(PRIMARY_ROOT, args.jobId), { recursive: true, force: true }),
      rm(join(FALLBACK_ROOT, args.jobId), { recursive: true, force: true }),
      rm(join(LEGACY_ROOT, args.jobId), { recursive: true, force: true }),
    ]);
    return { ok: true };
  },
  async readBlobBytes(args) {
    if (args.sizeBytes > args.maxBytes) {
      throw new Error(
        `文件 ${(args.sizeBytes / 1024 / 1024).toFixed(2)}MB 超过导出上限 ` +
          `${(args.maxBytes / 1024 / 1024).toFixed(2)}MB，未导出。`,
      );
    }
    // 生产 blob 在 <spaceDir>/blobs/objects；构建沙箱的隔离副本在
    // .space-build/data-workspaces/<session>/blobs/objects，spaceDir 仍指向
    // 产物目录，故两个位置都扫。命中靠 etag 哈希/大小+内容去重保证不拿错文件。
    const bases = [
      args.spaceDir,
      join(homedir(), "workspace", "ts-spaces", args.slug),
    ];
    const roots: string[] = [];
    for (const base of bases) {
      roots.push(join(base, "blobs", "objects"));
      const sessions = await readdir(join(base, ".space-build", "data-workspaces")).catch(
        () => [] as string[],
      );
      for (const session of sessions) {
        roots.push(join(base, ".space-build", "data-workspaces", session, "blobs", "objects"));
      }
    }
    const etag = args.etag.replace(/^"|"$/g, "").toLowerCase();
    const isHash = /^[0-9a-f]{64}$/.test(etag);
    const safeKey =
      !args.key.startsWith("/") && !args.key.split("/").includes("..") ? args.key : null;

    const candidates: string[] = [];
    for (const root of roots) {
      if (isHash) candidates.push(join(root, etag.slice(0, 2), etag));
      if (safeKey) candidates.push(join(root, safeKey));
    }
    for (const path of candidates) {
      const bytes = await readIfSize(path, args.sizeBytes);
      if (bytes && bytes.length <= args.maxBytes) {
        return { dataBase64: bytes.toString("base64"), byteLength: bytes.length };
      }
    }

    // 直达路径没命中：按大小扫描 objects，etag 是内容哈希时再验哈希；
    // 同一文件在生产/沙箱多份拷贝按内容哈希去重，只接受唯一内容，避免错发。
    const distinct = new Map<string, Buffer>();
    for (const root of roots) {
      const shards = await readdir(root).catch(() => [] as string[]);
      for (const shard of shards) {
        const names = await readdir(join(root, shard)).catch(() => [] as string[]);
        for (const name of names) {
          // 对象文件名不是内容哈希（etag 才是，2027-01-02 沙箱实测），
          // 不能按文件名过滤，只能按大小读入后验内容哈希。
          const bytes = await readIfSize(join(root, shard, name), args.sizeBytes);
          if (!bytes || bytes.length > args.maxBytes) continue;
          const digest = createHash("sha256").update(bytes).digest("hex");
          if (isHash && digest !== etag) continue;
          distinct.set(digest, bytes);
        }
      }
    }
    const matches = [...distinct.values()];
    const only = matches[0];
    if (matches.length === 1 && only) {
      return { dataBase64: only.toString("base64"), byteLength: only.length };
    }
    if (matches.length > 1) {
      throw new Error("导出失败：blob 目录里有多个同大小文件且无法用哈希区分，未导出以免错发。");
    }
    throw new Error(
      `导出失败：在 blob 目录里找不到这个文件（key=${args.key}，etag=${args.etag}，` +
        `sizeBytes=${args.sizeBytes}，spaceDir=${args.spaceDir}，已扫 ${roots.join(" ; ")}），可能已被清理。`,
    );
  },
});
