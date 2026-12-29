import { lstat, localCopy, mkdtemp, open, readFile, realpath, rm } from "@toonflow/file";
import { mediaInputOptions } from "@toonflow/ffmpeg";
import { thumbnailPath, thumbnailSizes } from "@toonflow/node-shared/mediaTypes";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mediaEnvironment, prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { withWorkspaceWrite } from "@/utils/workspace";
import { writeWorkspaceFile } from "@/utils/workspace/files";

// 与画布播放器写入的封面档位一致：视频最大一档由播放器截首帧写成，其余档位服务端从它缩小。
const posterSize = thumbnailSizes.at(-1)!;
const posterTimeout = 30000;

function changedAt(info: { mtimeMs: number; ctimeMs: number }) {
  return Math.max(info.mtimeMs, info.ctimeMs);
}

async function find(path: string) {
  return lstat(path).then(info => info.isFile() ? info : undefined, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

/**
 * 视频生成成功后立即截取首帧，写入最大一档封面（`.1024.webp`）。
 * 浏览器在画布上只显示封面缩略图，新视频没有封面时节点会是空白，直到播放器加载原视频再补写封面；
 * 由服务端在任务成功时直接写入，页面无需先加载原视频即可显示封面。失败时只记录警告，不影响任务结果。
 */
export async function ensureVideoPoster(path: string, ownerUserId?: string, signal?: AbortSignal) {
  const source = await find(path);
  if (!source) return;
  const poster = thumbnailPath(path, posterSize);
  const existing = await find(poster);
  if (existing && existing.mtimeMs >= changedAt(source)) return poster;

  const timeout = AbortSignal.timeout(posterTimeout);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const tools = await prepareWorkspaceFfmpeg(active);
  // ffmpeg 读不到云端文件存储，先取一份本机临时副本。
  const local = await localCopy(path);
  let directory = "";
  let temporaryRoot = "";
  try {
    const header = Buffer.alloc(16);
    const handle = await open(path, "r");
    try { await handle.read(header, 0, header.length, 0); }
    finally { await handle.close(); }
    const inputOptions = mediaInputOptions(header, true);
    temporaryRoot = await realpath(tmpdir());
    directory = await mkdtemp(join(temporaryRoot, "toonflowVideoPoster"));
    const frame = join(directory, "poster.png");
    const child = Bun.spawn([tools.ffmpeg, "-hide_banner", "-v", "error", "-nostdin", "-n", ...inputOptions,
      "-i", local.path, "-map", "0:V:0", "-frames:v", "1",
      "-vf", `scale='min(${posterSize},iw)':'min(${posterSize},ih)':force_original_aspect_ratio=decrease`,
      "-c:v", "png", "-f", "image2", "-update", "1", frame], {
      cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true, signal: active, env: mediaEnvironment(),
    });
    const readErrors = async () => {
      const decoder = new TextDecoder();
      let details = "";
      for await (const chunk of child.stderr) details = (details + decoder.decode(chunk, { stream: true })).slice(-1000);
      return details + decoder.decode();
    };
    const [details, code] = await Promise.all([readErrors(), child.exited]).finally(() => child.exited);
    active.throwIfAborted();
    if (code !== 0) {
      console.warn("视频封面截帧失败", path, details.trim());
      return;
    }
    const png = await readFile(frame, { signal: active });
    if (!png.length) return;
    // 与浏览器 capturePoster 一致：WebP 质量 82；不支持 WebP 编码时仍以图片内容识别格式。
    const webp = Buffer.from(await new Bun.Image(png).webp({ quality: 82 }).bytes());
    await withWorkspaceWrite({ bytes: webp.byteLength, replace: poster }, () => writeWorkspaceFile(poster, webp), ownerUserId);
    return poster;
  } finally {
    try {
      if (directory && dirname(directory) === temporaryRoot) await rm(directory, { recursive: true, force: true });
    } finally { await local.release(); }
  }
}
