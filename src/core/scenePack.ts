// 轻量场景包（Scene Pack）：把用户指定格矩形“烘焙后的可见层结果”打成自包含小包，
// 并提供同一份读取器（decodeScenePack）离线还原预览。
//
// 约束（题目硬性要求）：
//  - 本条只接受“每格最终能表示成一张同尺寸 RGBA 贴片”的场景；重叠层已在格内合成。
//  - 空格索引 0；其余物理贴片用非零 16 位索引（1..65535）。
//  - 两种组织都被本读取器完整支持：
//      materialized：每格仅 2 字节索引，朝向已物化进图像（翻转等价图各存一份）。
//      orientation ：每格 2 字节索引 + 1 字节朝向，共享翻转等价图（每格多 1 字节，读取时变换）。
//  - 朝向只允许：恒等 / 水平翻转 / 垂直翻转 / 两者（0/1/2/3）。禁止用 90° 旋转冒充翻转。
//  - 归并按“完整像素变换”判等：先哈希分桶，桶内仍逐字节核对；只换颜色、部分透明相似、
//    90° 转图都不会被误并。
//  - 图像按固定格序保存原始 RGBA 字节；尺寸、格流组织、图块表写在清单（manifest）。
//  - 索引超范围拒绝、尺寸损坏拒绝、清单缺图拒绝、非法朝向拒绝；一律不截断。
//
// 本模块不依赖 DOM / React，可直接在 node:test 中执行。

import type { ProjectData, RegionRect } from './types';

/** 朝向：bit0 = 水平翻转，bit1 = 垂直翻转。0/1/2/3 = 恒等 / 水平 / 垂直 / 两者。 */
export type Orientation = 0 | 1 | 2 | 3;
export type PackLayoutMode = 'materialized' | 'orientation';

export const ORIENTATION_LABELS: readonly string[] = ['恒等', '水平翻转', '垂直翻转', '水平+垂直翻转'];
export const ORIENTATION_CODES: readonly string[] = ['id', 'h', 'v', 'hv'];

/** 每格格流字节数：materialized=2（索引），orientation=3（索引+朝向）。 */
export function cellBytesFor(mode: PackLayoutMode): 2 | 3 {
  return mode === 'orientation' ? 3 : 2;
}

export function isOrientation(v: unknown): v is Orientation {
  return v === 0 || v === 1 || v === 2 || v === 3;
}

/** 应用一次像素翻转（恒等/水平/垂直/两者）。返回新 Uint8Array（RGBA）。 */
export function applyOrientation(
  src: Uint8Array | Uint8ClampedArray,
  size: number,
  ori: Orientation,
): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const flipH = (ori & 1) !== 0;
  const flipV = (ori & 2) !== 0;
  for (let y = 0; y < size; y++) {
    const sy = flipV ? size - 1 - y : y;
    for (let x = 0; x < size; x++) {
      const sx = flipH ? size - 1 - x : x;
      const si = (sy * size + sx) * 4;
      const di = (y * size + x) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = src[si + 3];
    }
  }
  return out;
}

function bytesEqual(a: Uint8Array | Uint8ClampedArray, b: Uint8Array | Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 字典序比较（用于求“规范形”最小值）。 */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/** FNV-1a（32 位）字节哈希；仅用于分桶加速，判等仍逐字节核对。 */
export function fnv1aBytes(bytes: Uint8Array | Uint8ClampedArray, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function hashHex(bytes: Uint8Array | Uint8ClampedArray): string {
  return fnv1aBytes(bytes).toString(16).padStart(8, '0');
}

export interface CanonicalTile {
  /** 翻转轨道内的最小字节表示。 */
  canonical: Uint8Array;
  /** 把 canonical 施加该朝向后即可还原原图（因翻转是对合，方向与求法一致）。 */
  orientation: Orientation;
}

/**
 * 计算贴片的“翻转规范形”与还原朝向。
 * 只枚举 4 种翻转（恒等/水平/垂直/两者）；90°/270° 旋转不在轨道内，
 * 因此任意 90° 转图不会被并入同一类。
 */
export function canonicalizeTile(
  src: Uint8Array | Uint8ClampedArray,
  size: number,
): CanonicalTile {
  const expected = size * size * 4;
  if (src.length !== expected) {
    throw new Error(`贴片字节数 ${src.length} 与 ${size}×${size}×4=${expected} 不符`);
  }
  let best = 0 as Orientation;
  let bestBytes = applyOrientation(src, size, 0);
  for (const c of [1, 2, 3] as Orientation[]) {
    const variant = applyOrientation(src, size, c);
    if (compareBytes(variant, bestBytes) < 0) {
      best = c;
      bestBytes = variant;
    }
  }
  return { canonical: bestBytes, orientation: best };
}

// ---- 打包构建 ----

/** 一个格的输入：empty=true 表示空格；否则提供 size×size×4 的 RGBA 合成结果。 */
export interface CellInput {
  empty: boolean;
  rgba?: Uint8Array;
}

export interface PackTileEntry {
  /** 物理索引（1 起）。 */
  i: number;
  /** 存储图像（规范形/原始）的像素哈希，仅用于完整性核对。 */
  h: string;
}

export interface PackManifest {
  format: 'ortho-tile-scene-pack';
  formatVersion: 1;
  layout: PackLayoutMode;
  cellBytes: 2 | 3;
  cellStreamLayout: string;
  tileSize: number;
  imageCols: number;
  imageRows: number;
  imageWidth: number;
  imageHeight: number;
  region: { x: number; y: number; w: number; h: number };
  cellCount: number;
  emptyCells: number;
  tileCount: number;
  imageBytes: number;
  cellStreamBytes: number;
  tiles: PackTileEntry[];
}

export interface PackByteAccounting {
  mode: PackLayoutMode;
  cellCount: number;
  emptyCells: number;
  /** 物理贴片数量（图像里的格数）。 */
  tileCount: number;
  imageBytes: number;
  cellStreamBytes: number;
  manifestBytes: number;
  /** 容器固定开销：magic(8) + manifest 长度(4)。 */
  fixedOverheadBytes: number;
  /** 完整包总量（容器实际字节数）。 */
  containerBytes: number;
}

export interface BuiltScenePack {
  manifest: PackManifest;
  container: Uint8Array;
  accounting: PackByteAccounting;
}

export const PACK_MAGIC = 'TLSPK01\n'; // 8 字节
const PACK_FIXED_OVERHEAD = PACK_MAGIC.length + 4;
export const PACK_TILE_INDEX_MAX = 0xffff; // 16 位非零索引上限

interface PhysTile {
  bytes: Uint8Array;
  hash: string;
}

interface BucketedTiles {
  list: PhysTile[];
  buckets: Map<string, number[]>; // hash -> 物理索引(1 起)
}

function findOrAdd(bucketed: BucketedTiles, bytes: Uint8Array): number {
  const h = hashHex(bytes);
  const bucket = bucketed.buckets.get(h);
  if (bucket) {
    for (const idx of bucket) {
      if (bytesEqual(bucketed.list[idx - 1].bytes, bytes)) return idx; // 哈希相等仍逐字节核对
    }
  }
  if (bucketed.list.length >= PACK_TILE_INDEX_MAX) {
    throw new Error(`物理贴片数超过 16 位非零索引上限 ${PACK_TILE_INDEX_MAX}`);
  }
  bucketed.list.push({ bytes, hash: h });
  const idx = bucketed.list.length;
  const arr = bucketed.buckets.get(h);
  if (arr) arr.push(idx);
  else bucketed.buckets.set(h, [idx]);
  return idx;
}

function validateCells(cells: CellInput[], rect: RegionRect, tileSize: number): void {
  if (!Number.isInteger(rect.x) || !Number.isInteger(rect.y) || rect.w <= 0 || rect.h <= 0) {
    throw new Error('场景包矩形必须为整数起点且宽高为正整数');
  }
  const expected = rect.w * rect.h;
  if (cells.length !== expected) {
    throw new Error(`格输入数量 ${cells.length} 与矩形 ${rect.w}×${rect.h}=${expected} 不符`);
  }
  if (!Number.isInteger(tileSize) || tileSize <= 0) {
    throw new Error(`贴片边长必须为正整数，实际 ${tileSize}`);
  }
  const want = tileSize * tileSize * 4;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c.empty) continue;
    if (!c.rgba || c.rgba.length !== want) {
      throw new Error(`格 #${i} 的 RGBA 字节数应为 ${want}，实际 ${c.rgba?.length ?? 0}`);
    }
  }
}

function buildStream(
  cellIndices: number[],
  cellOrientations: Orientation[] | null,
  mode: PackLayoutMode,
): Uint8Array {
  const cellBytes = cellBytesFor(mode);
  const stream = new Uint8Array(cellIndices.length * cellBytes);
  for (let i = 0; i < cellIndices.length; i++) {
    const idx = cellIndices[i];
    const o = i * cellBytes;
    stream[o] = idx & 0xff;
    stream[o + 1] = (idx >>> 8) & 0xff;
    if (mode === 'orientation') {
      const ori = cellOrientations ? cellOrientations[i] : 0;
      stream[o + 2] = ori & 0xff;
    }
  }
  return stream;
}

/**
 * 从烘焙好的逐格 RGBA 构建场景包（完整候选：编码后立即解码并逐格核对，不一致则抛错）。
 * mode='materialized'：原始贴片逐字节去重（翻转等价但字节不同则各存一份）。
 * mode='orientation'：按翻转规范形去重（翻转等价共享一张图），每格记录朝向字节。
 */
export function buildScenePack(
  cells: CellInput[],
  rect: RegionRect,
  tileSize: number,
  mode: PackLayoutMode,
): BuiltScenePack {
  validateCells(cells, rect, tileSize);
  const bucketed: BucketedTiles = { list: [], buckets: new Map() };
  const indices = new Array<number>(cells.length);
  const orientations: Orientation[] = new Array<Orientation>(cells.length).fill(0);
  let emptyCells = 0;

  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    if (cell.empty) {
      indices[i] = 0;
      emptyCells++;
      continue;
    }
    const rgba = cell.rgba as Uint8Array;
    if (mode === 'materialized') {
      indices[i] = findOrAdd(bucketed, rgba);
    } else {
      const { canonical, orientation } = canonicalizeTile(rgba, tileSize);
      indices[i] = findOrAdd(bucketed, canonical);
      orientations[i] = orientation;
    }
  }

  const tileCount = bucketed.list.length;
  const imageCols = tileCount > 0 ? tileCount : 0;
  const imageRows = tileCount > 0 ? 1 : 0;
  const imageWidth = imageCols * tileSize;
  const imageHeight = imageRows * tileSize;
  const imageBytes = new Uint8Array(tileCount * tileSize * tileSize * 4);
  for (let i = 0; i < tileCount; i++) {
    imageBytes.set(bucketed.list[i].bytes, i * tileSize * tileSize * 4);
  }

  const stream = buildStream(indices, mode === 'orientation' ? orientations : null, mode);

  const manifest: PackManifest = {
    format: 'ortho-tile-scene-pack',
    formatVersion: 1,
    layout: mode,
    cellBytes: cellBytesFor(mode),
    cellStreamLayout:
      mode === 'orientation'
        ? 'row-major; 2-byte LE physical index (0=empty) + 1-byte orientation(0=id,1=h,2=v,3=hv)'
        : 'row-major; 2-byte LE physical index (0=empty); orientation already materialized into image',
    tileSize,
    imageCols,
    imageRows,
    imageWidth,
    imageHeight,
    region: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
    cellCount: cells.length,
    emptyCells,
    tileCount,
    imageBytes: imageBytes.length,
    cellStreamBytes: stream.length,
    tiles: bucketed.list.map((t, i) => ({ i: i + 1, h: t.hash })),
  };

  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const container = new Uint8Array(PACK_FIXED_OVERHEAD + manifestBytes.length + imageBytes.length + stream.length);
  let o = 0;
  for (let i = 0; i < PACK_MAGIC.length; i++) container[o++] = PACK_MAGIC.charCodeAt(i) & 0xff;
  const mlen = manifestBytes.length;
  container[o++] = mlen & 0xff;
  container[o++] = (mlen >>> 8) & 0xff;
  container[o++] = (mlen >>> 16) & 0xff;
  container[o++] = (mlen >>> 24) & 0xff;
  container.set(manifestBytes, o);
  o += manifestBytes.length;
  container.set(imageBytes, o);
  o += imageBytes.length;
  container.set(stream, o);

  // 生成完整候选后立即回读并逐格核对；任何偏差都视为构建失败。
  const decoded = decodeScenePack(container);
  const verify = verifyDecodedMatchesOriginal(decoded, cells, tileSize);
  if (!verify.identical) {
    throw new Error(`场景包候选自检失败：${verify.mismatches.length} 格与烘焙原图不一致`);
  }

  const accounting: PackByteAccounting = {
    mode,
    cellCount: cells.length,
    emptyCells,
    tileCount,
    imageBytes: imageBytes.length,
    cellStreamBytes: stream.length,
    manifestBytes: manifestBytes.length,
    fixedOverheadBytes: PACK_FIXED_OVERHEAD,
    containerBytes: container.length,
  };

  return { manifest, container, accounting };
}

// ---- 读取器（decode）----

export interface DecodedCell {
  /** 物理索引；0 = 空格。 */
  index: number;
  orientation: Orientation;
}

export interface DecodedScenePack {
  manifest: PackManifest;
  tileSize: number;
  region: RegionRect;
  width: number;
  height: number;
  /** 存储图像（materialized=原始；orientation=规范形），长度 = tileCount。 */
  tiles: Uint8Array[];
  /** 行主序格描述，长度 = width*height。 */
  cells: DecodedCell[];
}

function fail(msg: string): never {
  throw new Error(`场景包读取失败：${msg}`);
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function validateManifest(m: unknown): PackManifest {
  if (typeof m !== 'object' || m === null || Array.isArray(m)) fail('清单不是对象');
  const o = m as Record<string, unknown>;
  if (o.format !== 'ortho-tile-scene-pack') fail(`清单 format 非法：${String(o.format)}`);
  if (o.formatVersion !== 1) fail(`不支持的清单版本：${String(o.formatVersion)}`);
  if (o.layout !== 'materialized' && o.layout !== 'orientation') fail(`未知组织：${String(o.layout)}`);
  const mode = o.layout as PackLayoutMode;
  if (o.cellBytes !== cellBytesFor(mode)) fail('cellBytes 与组织不一致（损坏的清单）');
  if (!isInt(o.tileSize) || (o.tileSize as number) <= 0) fail('tileSize 必须是正整数');
  if (!isInt(o.imageCols) || (o.imageCols as number) < 0) fail('imageCols 非法');
  if (!isInt(o.imageRows) || (o.imageRows as number) < 0) fail('imageRows 非法');
  if (!isInt(o.cellCount) || (o.cellCount as number) <= 0) fail('cellCount 必须为正整数');
  if (!isInt(o.emptyCells) || (o.emptyCells as number) < 0) fail('emptyCells 非法');
  if (!isInt(o.tileCount) || (o.tileCount as number) < 0) fail('tileCount 非法');
  if ((o.tileCount as number) > PACK_TILE_INDEX_MAX) fail('tileCount 超出 16 位非零索引上限');
  if (!isInt(o.imageBytes) || (o.imageBytes as number) < 0) fail('imageBytes 非法');
  if (!isInt(o.cellStreamBytes) || (o.cellStreamBytes as number) < 0) fail('cellStreamBytes 非法');
  if (typeof o.region !== 'object' || o.region === null) fail('缺少 region');
  const r = o.region as Record<string, unknown>;
  if (!isInt(r.x) || !isInt(r.y) || !isInt(r.w) || !isInt(r.h) || (r.w as number) <= 0 || (r.h as number) <= 0) {
    fail('region 非法');
  }
  if ((r.w as number) * (r.h as number) !== (o.cellCount as number)) fail('region 尺寸与 cellCount 不一致');
  if (!Array.isArray(o.tiles) || o.tiles.length !== (o.tileCount as number)) fail('图块表长度与 tileCount 不一致');
  for (const t of o.tiles as unknown[]) {
    if (typeof t !== 'object' || t === null) fail('图块表条目非法');
    const e = t as Record<string, unknown>;
    if (!isInt(e.i) || (e.i as number) < 1) fail('图块表索引必须为正整数');
    if (typeof e.h !== 'string') fail('图块表缺少哈希');
  }
  const ts = o.tileSize as number;
  const tileCount = o.tileCount as number;
  const cols = o.imageCols as number;
  const rows = o.imageRows as number;
  if (tileCount > 0) {
    if (cols <= 0 || rows <= 0) fail('有图块时图像列/行必须为正');
    if (cols * rows !== tileCount) fail('图像列×行与 tileCount 不一致');
  } else if (cols !== 0 || rows !== 0) {
    fail('无图块时图像列/行必须为 0');
  }
  if (!isInt(o.imageWidth) || !isInt(o.imageHeight)) fail('imageWidth/Height 非法');
  if ((o.imageWidth as number) !== cols * ts || (o.imageHeight as number) !== rows * ts) {
    fail('图像尺寸与 tileSize×列/行不一致（损坏尺寸）');
  }
  if ((o.imageBytes as number) !== tileCount * ts * ts * 4) fail('清单声明图像字节数与图块数不符');
  if ((o.cellStreamBytes as number) !== (o.cellCount as number) * cellBytesFor(mode)) {
    fail('清单声明格流字节数与格数不符');
  }
  return o as unknown as PackManifest;
}

/**
 * 读取并严格校验场景包容器，返回可离线还原的读取结果。
 * 拒绝：清单缺图/尺寸与图块表不符、格流长度不符、图像字节长度不符、
 *       索引超出物理图块范围、非法朝向、文件截断/多余字节、图块像素哈希不符。
 */
export function decodeScenePack(container: Uint8Array): DecodedScenePack {
  if (container.length < PACK_FIXED_OVERHEAD) fail('文件过短，不是完整场景包');
  for (let i = 0; i < PACK_MAGIC.length; i++) {
    if (container[i] !== (PACK_MAGIC.charCodeAt(i) & 0xff)) fail('magic 不匹配，不是场景包');
  }
  let o = PACK_MAGIC.length;
  const mlen = container[o] | (container[o + 1] << 8) | (container[o + 2] << 16) | (container[o + 3] << 24);
  o += 4;
  if (mlen < 0 || o + mlen > container.length) fail('清单长度越界（文件被截断）');
  const manifestText = new TextDecoder().decode(container.subarray(o, o + mlen));
  o += mlen;
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestText);
  } catch (e) {
    fail(`清单 JSON 解析失败：${(e as Error).message}`);
  }
  const manifest = validateManifest(rawManifest);

  const ts = manifest.tileSize;
  const tileBytes = ts * ts * 4;
  const expectedImage = manifest.tileCount * tileBytes;
  const expectedStream = manifest.cellCount * manifest.cellBytes;
  const imageStart = o;
  const streamStart = imageStart + expectedImage;
  const end = streamStart + expectedStream;
  if (container.length !== end) {
    fail(`长度不符：应为 ${end} 字节，实际 ${container.length}（损坏尺寸或截断）`);
  }
  // 清单缺图：声明有图块却拿不到像素。
  if (manifest.tileCount > 0 && expectedImage === 0) fail('清单缺图：图块缺失');
  const imageSlice = container.subarray(imageStart, streamStart);
  const streamSlice = container.subarray(streamStart, end);

  // 图像完整性：每个存储图块的像素哈希必须与图块表一致。
  const tiles: Uint8Array[] = [];
  for (let i = 0; i < manifest.tileCount; i++) {
    const bytes = imageSlice.slice(i * tileBytes, (i + 1) * tileBytes);
    const h = hashHex(bytes);
    if (h !== manifest.tiles[i].h) {
      fail(`图块 #${i + 1} 像素哈希不符（期望 ${manifest.tiles[i].h}，实际 ${h}），图像已损坏`);
    }
    tiles.push(bytes);
  }

  const cellCount = manifest.cellCount;
  const cells: DecodedCell[] = new Array(cellCount);
  const cb = manifest.cellBytes;
  for (let i = 0; i < cellCount; i++) {
    const p = i * cb;
    const index = streamSlice[p] | (streamSlice[p + 1] << 8);
    let orientation: Orientation = 0;
    if (manifest.layout === 'orientation') {
      const ori = streamSlice[p + 2];
      if (!isOrientation(ori)) fail(`格 #${i} 朝向非法：${ori}（只允许 0..3 翻转）`);
      orientation = ori;
    }
    if (index < 0 || index > manifest.tileCount) {
      fail(`格 #${i} 物理索引 ${index} 超出范围（0..${manifest.tileCount}），不截断`);
    }
    cells[i] = { index, orientation };
  }

  return {
    manifest,
    tileSize: ts,
    region: { ...manifest.region },
    width: manifest.region.w,
    height: manifest.region.h,
    tiles,
    cells,
  };
}

/** 读取器中取某格渲染用的 RGBA；空格返回 null。朝向在读取时施加（orientation 组织）。 */
export function decodedCellRgba(decoded: DecodedScenePack, cx: number, cy: number): Uint8Array | null {
  const lx = cx - decoded.region.x;
  const ly = cy - decoded.region.y;
  if (lx < 0 || ly < 0 || lx >= decoded.width || ly >= decoded.height) {
    throw new Error(`格 (${cx},${cy}) 不在场景包区域内`);
  }
  const cell = decoded.cells[ly * decoded.width + lx];
  if (cell.index === 0) return null;
  const stored = decoded.tiles[cell.index - 1];
  if (decoded.manifest.layout === 'orientation' && cell.orientation !== 0) {
    return applyOrientation(stored, decoded.tileSize, cell.orientation);
  }
  return stored;
}

export interface PackVerifyResult {
  identical: boolean;
  mismatches: Array<{ cellX: number; cellY: number; reason: string }>;
}

/** 逐格核对“解码结果（含朝向还原）”与构建时烘焙的原图是否逐字节一致。 */
export function verifyDecodedMatchesOriginal(
  decoded: DecodedScenePack,
  cells: CellInput[],
  tileSize: number,
): PackVerifyResult {
  const mismatches: PackVerifyResult['mismatches'] = [];
  const { region, width, height } = decoded;
  if (cells.length !== width * height) {
    return { identical: false, mismatches: [{ cellX: region.x, cellY: region.y, reason: '格数不一致' }] };
  }
  for (let iy = 0; iy < height; iy++) {
    for (let ix = 0; ix < width; ix++) {
      const i = iy * width + ix;
      const original = cells[i];
      const got = decodedCellRgba(decoded, region.x + ix, region.y + iy);
      const cellX = region.x + ix;
      const cellY = region.y + iy;
      if (original.empty) {
        if (got !== null) mismatches.push({ cellX, cellY, reason: '原图为空但包内非空' });
        continue;
      }
      if (got === null) {
        mismatches.push({ cellX, cellY, reason: '原图非空但包内为空' });
        continue;
      }
      if (got.length !== tileSize * tileSize * 4 || !bytesEqual(got, original.rgba as Uint8Array)) {
        mismatches.push({ cellX, cellY, reason: '像素不一致' });
      }
    }
  }
  return { identical: mismatches.length === 0, mismatches };
}

// ---- 源签名（用于“旧包待重建”判定）----

/** 把字符串逐段混入 FNV-1a，避免拼接超大图集 dataURL。 */
function fnvUpdate(h: number, s: string): number {
  let acc = h >>> 0;
  for (let i = 0; i < s.length; i++) {
    acc ^= s.charCodeAt(i) & 0xff;
    acc = Math.imul(acc, 0x01000193);
  }
  return acc >>> 0;
}

/**
 * 计算“打包来源”签名：图集 dataURL、地形映射、图层显隐/不透明度/格数据、矩形、组织方式。
 * 任何一项变化都会使旧包失效（待重建）；不含构建时写入的派生像素。
 */
export function computeSourceSignature(
  project: ProjectData,
  rect: RegionRect,
  mode: PackLayoutMode,
): string {
  let h = 0x811c9dc5;
  h = fnvUpdate(h, project.atlas.dataUrl);
  h = fnvUpdate(h, `${project.atlas.cols}x${project.atlas.rows}@${project.atlas.tileSize}`);
  for (const t of project.terrains) {
    h = fnvUpdate(h, `T:${t.id}:${t.mapping.join(',')}`);
  }
  for (const l of project.layers) {
    h = fnvUpdate(h, `L:${l.id}:${l.visible ? 1 : 0}:${l.opacity}`);
    const keys = Object.keys(l.cells).sort();
    for (const k of keys) h = fnvUpdate(h, `${k}=${l.cells[k]}`);
  }
  h = fnvUpdate(h, `R:${rect.x},${rect.y},${rect.w},${rect.h}`);
  h = fnvUpdate(h, `M:${mode}`);
  return h.toString(16).padStart(8, '0');
}

// ---- 16 格 / 128 格 翻转共享对照实验 ----

function makeAsymmetricTile(size = 4): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      out[i] = 16 + x * 60; // 依赖 x：水平翻转后不同
      out[i + 1] = 10 + y * 60; // 依赖 y：垂直翻转后不同
      out[i + 2] = 30 + ((x * 5 + y * 3) % 7) * 20;
      out[i + 3] = x === 0 && y === size - 1 ? 128 : 255; // 一个部分透明标记
    }
  }
  return out;
}

function makeSelfSymmetricTile(size = 4): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xx = Math.min(x, size - 1 - x); // 关于水平翻转对称
      const i = (y * size + x) * 4;
      out[i] = 40 + xx * 80;
      out[i + 1] = 30 + y * 50;
      out[i + 2] = 120;
      out[i + 3] = 255;
    }
  }
  return out;
}

const EXPERIMENT_PATTERN: ReadonlyArray<'A' | 'B' | 'S' | 'E'> = [
  'A', 'B', 'A', 'B',
  'S', 'E', 'A', 'B',
  'B', 'A', 'E', 'S',
  'A', 'A', 'B', 'E',
];

function cellsFromPattern(pattern: ReadonlyArray<'A' | 'B' | 'S' | 'E'>, tiles: {
  A: Uint8Array;
  B: Uint8Array;
  S: Uint8Array;
}): CellInput[] {
  return pattern.map((k) => (k === 'E' ? { empty: true } : { empty: false, rgba: tiles[k] }));
}

export interface ExperimentLayoutResult {
  mode: PackLayoutMode;
  accounting: PackByteAccounting;
}

export interface ExperimentSceneResult {
  /** 格数（16 或 128）。 */
  cellCount: number;
  label: string;
  materialized: ExperimentLayoutResult;
  orientation: ExperimentLayoutResult;
  /** 净字节 = 图像 + 格流（不含清单）；用于说明“节省方向”。 */
  netBytes: { materialized: number; orientation: number };
  /** 清单字节（两种组织各一份，长度可能不同）。 */
  manifestBytes: { materialized: number; orientation: number };
  /** 含清单的完整包总量。 */
  totalBytes: { materialized: number; orientation: number };
  /** 按“图像+格流净字节”判定哪种更小（题目关心的“节省方向”）。 */
  smallerByNet: PackLayoutMode;
  /** 按“含清单完整包总量”判定哪种更小（如实列出，不与净字节方向混谈）。 */
  smallerByTotal: PackLayoutMode;
}

export interface FlipCrossoverExperiment {
  tileSize: number;
  distinctRawTiles: number;
  distinctCanonicalTiles: number;
  scenes: ExperimentSceneResult[];
  explanation: string;
}

/**
 * 用一张非对称 4×4 图与其水平镜像，另加自身对称图、空格、重复贴片，
 * 分别构建 16 格与 128 格场景，比较两种组织的图像/格流净字节与完整包总量。
 */
export function buildFlipCrossoverExperiment(): FlipCrossoverExperiment {
  const size = 4;
  const A = makeAsymmetricTile(size);
  const B = applyOrientation(A, size, 1); // 水平镜像
  const S = makeSelfSymmetricTile(size);
  const tiles = { A, B, S };

  const pattern16 = EXPERIMENT_PATTERN;
  const pattern128 = Array.from({ length: 8 }, () => EXPERIMENT_PATTERN).flat();

  const runScene = (pattern: ReadonlyArray<'A' | 'B' | 'S' | 'E'>, label: string): ExperimentSceneResult => {
    const cells = cellsFromPattern(pattern, tiles);
    const rect = { x: 0, y: 0, w: pattern.length, h: 1 };
    const mat = buildScenePack(cells, rect, size, 'materialized');
    const ori = buildScenePack(cells, rect, size, 'orientation');
    const netMat = mat.accounting.imageBytes + mat.accounting.cellStreamBytes;
    const netOri = ori.accounting.imageBytes + ori.accounting.cellStreamBytes;
    return {
      cellCount: pattern.length,
      label,
      materialized: { mode: 'materialized', accounting: mat.accounting },
      orientation: { mode: 'orientation', accounting: ori.accounting },
      netBytes: { materialized: netMat, orientation: netOri },
      manifestBytes: { materialized: mat.accounting.manifestBytes, orientation: ori.accounting.manifestBytes },
      totalBytes: {
        materialized: mat.accounting.containerBytes,
        orientation: ori.accounting.containerBytes,
      },
      smallerByNet: netMat <= netOri ? 'materialized' : 'orientation',
      smallerByTotal:
        mat.accounting.containerBytes <= ori.accounting.containerBytes ? 'materialized' : 'orientation',
    };
  };

  const scenes = [runScene(pattern16, '16 格场景'), runScene(pattern128, '128 格场景')];

  return {
    tileSize: size,
    distinctRawTiles: 3, // A、B（镜像）、S（自身对称）原始字节各异
    distinctCanonicalTiles: 2, // A 与 B 共享翻转规范形；S 自成一类
    scenes,
    explanation:
      '共享翻转等价图把图像资产从 2 张（A、B 各一份）降到 1 张，恒定省下 1×4×4×4=64 字节；' +
      '但朝向组织让每个格多占 1 字节格流。格数少（16）时固定省下的图像字节占优，朝向组织更小；' +
      '格数多（128）时每格 +1 字节的累计开销超过固定省下的图像字节，物化组织更小。' +
      'S 自身对称、空格索引 0、重复贴片都按完整像素判等处理，不影响该方向随格数翻转的结论。',
  };
}
