// 参考图落盘：图生图/图生视频要把上游图片交给 Muse 生成任务作文件引用，
// 客户端把图片 base64 送入 action，这里写到 Space 目录下的 gen-inputs/<jobId>/。
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const INPUT_ROOT = join(
  homedir(),
  "workspace/ts-spaces/wu-xian-hua-bu/gen-inputs",
);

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
    response: z.object({ paths: z.array(z.string()) }),
    timeoutMs: 60_000,
  },
  removeGenInputs: {
    request: z.object({ jobId: z.string().regex(/^[a-zA-Z0-9-]{8,64}$/) }),
    response: z.object({ ok: z.boolean() }),
    timeoutMs: 30_000,
  },
});

export const handlers = definePrivilegedHandlers(contracts, {
  async writeGenInputs(args) {
    const dir = join(INPUT_ROOT, args.jobId);
    await mkdir(dir, { recursive: true });
    const paths: string[] = [];
    for (let i = 0; i < args.files.length; i++) {
      const file = args.files[i];
      if (!file) continue;
      const path = join(dir, `ref-${i}.${file.ext}`);
      await writeFile(path, Buffer.from(file.dataBase64, "base64"));
      paths.push(path);
    }
    return { paths };
  },
  async removeGenInputs(args) {
    await rm(join(INPUT_ROOT, args.jobId), { recursive: true, force: true }).catch(
      () => undefined,
    );
    return { ok: true };
  },
});
