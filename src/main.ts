/// <reference types="@songloft/plugin-sdk" />
import { jsonResponse, createRouter, parseQuery, type HTTPRequest, type HTTPResponse } from '@songloft/plugin-sdk';

/**
 * 音乐上传插件后端
 *
 * 前端把本地文件按 6MB 分片上传到插件数据目录，最后：
 *   1. 单分片（≤6MB）直接移动到 music:// 目标目录；
 *   2. 多分片先合并。宿主 fs 单文件写入上限 10MB，因此大文件借助
 *      `command` 权限调用系统命令（sh/cat 或 cmd/copy）合并，再移动到音乐目录。
 * 扫描入库与加入歌单由前端页面用用户 Token 调用宿主 REST API 完成。
 */

const router = createRouter();

const CHUNK_BYTES = 6 * 1024 * 1024;
const MAX_CHUNKS = 500;
const DEFAULT_UPLOAD_DIR = 'Uploads';
const UPLOAD_ROOT = 'uploads';
const UPLOAD_ID_RE = /^[a-z0-9]{6,48}$/;

type JsonObject = Record<string, unknown>;

function errorResponse(status: number, message: string): HTTPResponse {
  return jsonResponse({ error: message }, status);
}

/** 兼容宿主把 body 作为字符串或字节数组传入两种形态。 */
function parseBody(req: HTTPRequest): JsonObject {
  const raw = (req as unknown as { body?: unknown }).body;
  if (raw === null || raw === undefined || raw === '') return {};
  if (typeof raw === 'string') {
    return JSON.parse(raw) as JsonObject;
  }
  if (typeof (raw as { length?: unknown }).length === 'number') {
    const bytes = raw as unknown as ArrayLike<number>;
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      const slice: number[] = [];
      for (let j = i; j < Math.min(i + step, bytes.length); j++) slice.push(bytes[j]);
      binary += String.fromCharCode.apply(null, slice);
    }
    try {
      return JSON.parse(decodeURIComponent(escape(binary))) as JsonObject;
    } catch {
      return JSON.parse(binary) as JsonObject;
    }
  }
  return JSON.parse(String(raw)) as JsonObject;
}

function sanitizeSegment(input: unknown): string {
  let s = typeof input === 'string' ? input : '';
  s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^\.+$/, '_');
  s = s.replace(/[. ]+$/g, '');
  if (s.length > 120) s = s.slice(0, 120);
  return s;
}

/** 目标目录：相对音乐目录的多级路径，过滤非法字符与 .. 穿越。 */
function sanitizeDir(input: unknown): string {
  const raw = typeof input === 'string' ? input : '';
  const segments: string[] = [];
  for (const part of raw.split(/[\\/]+/)) {
    if (!part) continue;
    const seg = sanitizeSegment(part);
    if (!seg || seg === '.' || seg === '..') continue;
    segments.push(seg);
  }
  return segments.slice(0, 12).join('/');
}

function sanitizeFileName(input: unknown): string {
  const raw = typeof input === 'string' ? input : '';
  const base = raw.split(/[\\/]/).pop() || '';
  let name = sanitizeSegment(base);
  if (!name) return '';
  if (name.length > 180) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : '';
    name = name.slice(0, Math.max(1, 180 - ext.length)) + ext;
  }
  return name;
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function partPath(uploadId: string, index: number): string {
  return `${UPLOAD_ROOT}/${uploadId}/part-${pad4(index)}`;
}

function mergedPath(uploadId: string): string {
  return `${UPLOAD_ROOT}/${uploadId}/merged.bin`;
}

function musicUri(dir: string, name: string): string {
  return dir ? `music://${dir}/${name}` : `music://${name}`;
}

function newUploadId(): string {
  let rnd = '';
  try {
    rnd = (globalThis as unknown as { crypto: { randomBytes(size: number): { toString(enc: string): string } } })
      .crypto.randomBytes(6).toString('hex');
  } catch {
    rnd = Math.random().toString(16).slice(2, 10) + Date.now().toString(16);
  }
  return (`u${Date.now().toString(36)}${rnd}`).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
}

async function removeQuietly(path: string): Promise<void> {
  try {
    if (await songloft.fs.exists(path)) await songloft.fs.unlink(path);
  } catch (err) {
    songloft.log.warn(`清理失败 ${path}: ${String(err)}`);
  }
}

async function cleanupParts(uploadId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) await removeQuietly(partPath(uploadId, i));
  await removeQuietly(mergedPath(uploadId));
}

/** 分片合并：优先 sh+cat（Linux/macOS），失败再尝试 cmd+copy（Windows）。 */
async function mergeParts(uploadId: string, count: number, totalSize: number): Promise<{ ok: boolean; error?: string }> {
  const parts: string[] = [];
  for (let i = 0; i < count; i++) parts.push(partPath(uploadId, i));
  const out = mergedPath(uploadId);

  const shArgs = `cat ${parts.join(' ')} > ${out}`;
  const winParts = parts.map((p) => p.replace(/\//g, '\\'));
  const winOut = out.replace(/\//g, '\\');
  const cmdLine = `copy /b ${winParts.join('+')} ${winOut}`;

  const attempts: Array<{ program: string; args: string[]; label: string }> = [
    { program: 'sh', args: ['-c', shArgs], label: 'sh' },
    { program: 'cmd', args: ['/c', cmdLine], label: 'cmd' },
  ];

  const errors: string[] = [];
  for (const attempt of attempts) {
    try {
      const result = await songloft.command.exec(attempt.program, attempt.args, { timeout: 240000 });
      if (result.exitCode !== 0) {
        errors.push(`${attempt.label}: ${(result.stderr || result.stdout || `exit ${result.exitCode}`).trim().slice(0, 200)}`);
        await removeQuietly(out);
        continue;
      }
      const stat = await songloft.fs.stat(out).catch(() => null);
      if (!stat || stat.isDir || stat.size !== totalSize) {
        errors.push(`${attempt.label}: 合并后大小不符`);
        await removeQuietly(out);
        continue;
      }
      return { ok: true };
    } catch (err) {
      errors.push(`${attempt.label}: ${String(err).slice(0, 200)}`);
      await removeQuietly(out);
    }
  }
  return {
    ok: false,
    error: `合并分片失败（需要 command 权限，且系统需提供 sh 或 cmd）：${errors.join(' | ')}`,
  };
}

async function uniqueDestination(dir: string, fileName: string): Promise<{ uri: string; name: string; logicalPath: string }> {
  const dot = fileName.lastIndexOf('.');
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  let name = fileName;
  for (let n = 1; n <= 200; n++) {
    const uri = musicUri(dir, name);
    if (!(await songloft.fs.exists(uri))) {
      return { uri, name, logicalPath: dir ? `${dir}/${name}` : name };
    }
    name = `${base} (${n})${ext}`;
  }
  throw new Error('同名文件过多，请更换目标文件夹');
}

// ===== 路由 =====

router.get('/api/info', () =>
  jsonResponse({
    name: '音乐上传',
    maxChunkSize: CHUNK_BYTES,
    defaultDir: DEFAULT_UPLOAD_DIR,
  })
);

/** 浏览服务器 music:// 音乐目录（只返回子文件夹，不读取歌曲文件）。 */
router.get('/api/browse', async (req) => {
  const query = parseQuery(req.query || '');
  const rel = sanitizeDir(query.path || '');
  const target = rel ? `music://${rel}` : 'music://';

  let entries: Array<{ name: string; isDir: boolean }>;
  try {
    entries = await songloft.fs.readdir(target);
  } catch (err) {
    return errorResponse(500, `读取音乐目录失败：${String(err)}`);
  }

  const folders = entries
    .filter((entry) => entry.isDir && !entry.name.startsWith('.'))
    .map((entry) => ({
      name: entry.name,
      path: rel ? `${rel}/${entry.name}` : entry.name,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return jsonResponse({ path: rel, folders });
});

router.post('/api/upload/init', async (req) => {
  const body = parseBody(req);
  const fileName = sanitizeFileName(body.fileName);
  if (!fileName) return errorResponse(400, '文件名无效');
  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0) return errorResponse(400, '文件大小无效');

  const targetDir = sanitizeDir(body.targetDir === undefined ? DEFAULT_UPLOAD_DIR : body.targetDir);
  const uploadId = newUploadId();
  if (!UPLOAD_ID_RE.test(uploadId)) return errorResponse(500, '无法生成上传标识');

  await songloft.fs.mkdir(`${UPLOAD_ROOT}/${uploadId}`, { recursive: true });
  return jsonResponse({ uploadId, fileName, targetDir });
});

router.post('/api/upload/chunk', async (req) => {
  const body = parseBody(req);
  const uploadId = String(body.uploadId || '').toLowerCase();
  const index = Number(body.index);
  const data = typeof body.data === 'string' ? body.data : '';

  if (!UPLOAD_ID_RE.test(uploadId)) return errorResponse(400, 'uploadId 无效');
  if (!Number.isInteger(index) || index < 0 || index >= MAX_CHUNKS) return errorResponse(400, '分片序号无效');
  if (!data) return errorResponse(400, '分片数据为空');
  // base64 预检，避免无谓的内存分配；解码后仍需 ≤ 10MB（宿主 fs 上限）
  if (data.length > Math.ceil(CHUNK_BYTES * 4 / 3) + 8) return errorResponse(413, '分片数据过大');

  try {
    await songloft.fs.writeFile(partPath(uploadId, index), data, { encoding: 'base64' });
  } catch (err) {
    return errorResponse(500, `写入分片失败：${String(err)}`);
  }
  return jsonResponse({ uploadId, index });
});

router.post('/api/upload/complete', async (req) => {
  const body = parseBody(req);
  const uploadId = String(body.uploadId || '').toLowerCase();
  const fileName = sanitizeFileName(body.fileName);
  const targetDir = sanitizeDir(body.targetDir === undefined ? DEFAULT_UPLOAD_DIR : body.targetDir);
  const chunkCount = Number(body.chunkCount);
  const size = Number(body.size);

  if (!UPLOAD_ID_RE.test(uploadId)) return errorResponse(400, 'uploadId 无效');
  if (!fileName) return errorResponse(400, '文件名无效');
  if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > MAX_CHUNKS) return errorResponse(400, '分片数量无效');
  if (!Number.isFinite(size) || size <= 0) return errorResponse(400, '文件大小无效');

  let received = 0;
  for (let i = 0; i < chunkCount; i++) {
    try {
      const stat = await songloft.fs.stat(partPath(uploadId, i));
      if (stat.isDir) throw new Error('not a file');
      received += stat.size;
    } catch {
      await cleanupParts(uploadId, chunkCount);
      return errorResponse(400, `缺少分片 ${i + 1}/${chunkCount}，请重新上传`);
    }
  }
  if (received !== size) {
    await cleanupParts(uploadId, chunkCount);
    return errorResponse(400, `分片总大小不一致（收到 ${received} 字节，应为 ${size} 字节）`);
  }

  let source = partPath(uploadId, 0);
  let merged = false;
  if (chunkCount > 1) {
    const result = await mergeParts(uploadId, chunkCount, size);
    if (!result.ok) {
      await cleanupParts(uploadId, chunkCount);
      return errorResponse(500, result.error || '合并分片失败');
    }
    source = mergedPath(uploadId);
    merged = true;
  }

  try {
    const dest = await uniqueDestination(targetDir, fileName);
    await songloft.fs.rename(source, dest.uri);
    if (merged) await cleanupParts(uploadId, chunkCount);
    songloft.log.info(`上传完成：${dest.logicalPath}（${size} 字节，${chunkCount} 分片）`);
    return jsonResponse({
      path: dest.logicalPath,
      dir: targetDir,
      name: dest.name,
      size,
      chunks: chunkCount,
      merged,
    });
  } catch (err) {
    await cleanupParts(uploadId, chunkCount);
    return errorResponse(500, `写入音乐目录失败：${String(err)}`);
  }
});

router.post('/api/upload/abort', async (req) => {
  const body = parseBody(req);
  const uploadId = String(body.uploadId || '').toLowerCase();
  const count = Number(body.chunkCount);
  if (!UPLOAD_ID_RE.test(uploadId)) return errorResponse(400, 'uploadId 无效');
  if (!Number.isInteger(count) || count < 0 || count > MAX_CHUNKS) return errorResponse(400, '分片数量无效');
  await cleanupParts(uploadId, count);
  return jsonResponse({ aborted: true });
});

async function onInit(): Promise<void> {
  songloft.log.info('音乐上传插件已初始化');
}

async function onDeinit(): Promise<void> {
  songloft.log.info('音乐上传插件已卸载');
}

async function onHTTPRequest(req: HTTPRequest): Promise<HTTPResponse> {
  return await router.handle(req);
}

globalThis.onInit = onInit;
globalThis.onDeinit = onDeinit;
globalThis.onHTTPRequest = onHTTPRequest;
