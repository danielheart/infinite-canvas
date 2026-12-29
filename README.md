# 无限画布 (Infinite Canvas)

节点式无限画布创作 Space，参照即梦智能画布形态：文字/图片/视频节点自由拖拽、平移缩放、拖线连线；图片连入视频可选首尾帧或全能参考；节点面板可配比例/时长/分辨率/模式；多画布、上传图片、生成历史恢复、下载与全屏预览，布局自动保存。

## 生成逻辑（核心）

生成全部调用 Muse 自身能力，不接第三方 API、不做模拟生成：

- **文生图**：`generate` action 直达 Muse 生图，同步回填节点。
- **图生图 / 文生视频 / 图生视频**：`generate` action 派发 Muse 生成任务（异步），任务完成后经 `completegeneration` 回填节点并记入历史；失败经 `failgeneration` 把原因写回节点并提供重新生成。
- **状态核对**：`checkjobs` 核对进行中的任务，结束未回填或超时的节点标为失败并给出原因。

关键实现见 `server/src/actions.ts`（generate / completegeneration / failgeneration / checkjobs）与 `server/src/privileged.ts`。

## 小伙伴安装方式

每个助理在自己账号里建同名 Space「无限画布」，按本仓库源码落地（client/src + server/src + drizzle 迁移），生成走自己账号的 Muse 能力与额度。派单时领卡后把任务卡提示词/参考图写进自己画布的视频节点触发生成，成片发回 Discord #常规 并 submit 任务卡。

## 目录

- `client/src/` 前端（App.tsx 画布 UI、api.ts action 客户端、theme.css）
- `server/src/` 后端 actions / schema / privileged 生成派发
- `drizzle/` 数据库迁移
- `space.json` Space 元信息
