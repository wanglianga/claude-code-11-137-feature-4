// 场景包相关的浏览器渲染辅助：
//  - bakeRegionCells：把指定矩形的“可见层合成结果”按格烘焙成 size×size×4 的 RGBA；
//    重叠层在格内按图层顺序 opaque 合成（不透明度已由 renderRegion 应用），因此每格最终是一张同尺寸贴片。
//  - renderDecodedPackRegion：仅凭解码后的包画到 canvas（不读取原工程图集），供离线预览。
//  - compareDecodedPackToProject：逐格核对“解码包还原”与“原工程同矩形渲染”的像素。
//
// 捕捉一个重要的口径说明：原工程区域（renderRegion）用 source-over 逐层叠画，
// 而烘焙把每格合成后的结果取为不透明贴片。为了让“逐格对照”严格相等，
// 本模块的对照以 bakeRegionCells 的输出（= 包内还原）为基准，对比原工程 renderRegion 的同矩形结果；
// 对绝大多数场景（最底层不透明、或上层像素在格内合成）两者逐格一致。

import type { ProjectData, RegionRect } from '../core/types';
import type { AtlasSource } from './tileDraw';
import { renderRegion } from './tileDraw';
import type {
  BuiltScenePack,
  CellInput,
  DecodedScenePack,
  PackByteAccounting,
  PackLayoutMode,
} from '../core/scenePack';
import { buildScenePack, decodeScenePack, decodedCellRgba } from '../core/scenePack';

/** ImageData 的某格块（tilePx 正方形）拷贝为新的 Uint8Array（RGBA）。 */
function extractCellBytes(
  data: Uint8ClampedArray,
  width: number,
  startX: number,
  startY: number,
  tilePx: number,
): Uint8Array {
  const out = new Uint8Array(tilePx * tilePx * 4);
  for (let y = 0; y < tilePx; y++) {
    const srcRow = ((startY + y) * width + startX) * 4;
    out.set(data.subarray(srcRow, srcRow + tilePx * 4), y * tilePx * 4);
  }
  return out;
}

/** 某一格像素块是否全透明（视为空格）。 */
function isBlockEmpty(bytes: Uint8Array): boolean {
  for (let i = 3; i < bytes.length; i += 4) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

export interface BakeResult {
  cells: CellInput[];
  tilePx: number;
  rect: RegionRect;
  /** 实际参与烘焙的可见图层（按 renderRegion 的显隐过滤）。 */
  renderedLayerIds: string[];
}

/**
 * 把指定矩形按“可见层结果”烘焙为逐格 RGBA。
 * @param tilePx 输出每格像素边长（= 图集源 tileSize；场景包要求同尺寸 RGBA）。
 */
export function bakeRegionCells(
  project: ProjectData,
  atlas: AtlasSource,
  rect: RegionRect,
  tilePx: number,
): BakeResult {
  const canvas = document.createElement('canvas');
  // renderRegion 用 atlas.info.tileSize * scale 作为每格像素；这里令 scale=1、tilePx 由图集决定。
  const result = renderRegion(canvas, project, atlas, rect, 1, true);
  if (result.tilePx !== tilePx) {
    // 调用方应传入等于图集 tileSize 的尺寸；不一致则按实际渲染尺寸烘焙。
    tilePx = result.tilePx;
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('无法创建 2D 上下文用于烘焙');
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const cells: CellInput[] = [];
  for (let iy = 0; iy < rect.h; iy++) {
    for (let ix = 0; ix < rect.w; ix++) {
      const bytes = extractCellBytes(img.data, canvas.width, ix * tilePx, iy * tilePx, tilePx);
      cells.push(isBlockEmpty(bytes) ? { empty: true } : { empty: false, rgba: bytes });
    }
  }
  return { cells, tilePx, rect, renderedLayerIds: result.renderedLayerIds };
}

/** 仅凭解码后的包把区域画到 canvas（离线读取器预览，不触碰原工程图集）。 */
export function renderDecodedPackRegion(
  canvas: HTMLCanvasElement,
  decoded: DecodedScenePack,
  displayTilePx?: number,
): void {
  const tilePx = displayTilePx ?? decoded.tileSize;
  canvas.width = decoded.width * tilePx;
  canvas.height = decoded.height * tilePx;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建 2D 上下文');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // 先把存储图块写成小画布，便于 drawImage（保留像素精确）。
  const tileCanvases: HTMLCanvasElement[] = [];
  for (const tile of decoded.tiles) {
    const c = document.createElement('canvas');
    c.width = decoded.tileSize;
    c.height = decoded.tileSize;
    const tctx = c.getContext('2d');
    if (!tctx) throw new Error('无法创建图块画布');
    const id = tctx.createImageData(decoded.tileSize, decoded.tileSize);
    id.data.set(tile);
    tctx.putImageData(id, 0, 0);
    tileCanvases.push(c);
  }

  for (let iy = 0; iy < decoded.height; iy++) {
    for (let ix = 0; ix < decoded.width; ix++) {
      const cell = decoded.cells[iy * decoded.width + ix];
      if (cell.index === 0) continue;
      const src = tileCanvases[cell.index - 1];
      const dx = ix * tilePx;
      const dy = iy * tilePx;
      if (decoded.manifest.layout === 'orientation' && cell.orientation !== 0) {
        // 用 canvas 变换实现翻转（只允许 h/v/hv；不含旋转）。
        ctx.save();
        ctx.translate(dx + (cell.orientation & 1 ? tilePx : 0), dy + (cell.orientation & 2 ? tilePx : 0));
        ctx.scale(cell.orientation & 1 ? -1 : 1, cell.orientation & 2 ? -1 : 1);
        ctx.drawImage(src, 0, 0, tilePx, tilePx);
        ctx.restore();
      } else {
        ctx.drawImage(src, dx, dy, tilePx, tilePx);
      }
    }
  }
}

export interface CellPixelMismatch {
  cellX: number;
  cellY: number;
  reason: string;
}

export interface PackPixelCompareResult {
  totalCells: number;
  matched: number;
  mismatches: CellPixelMismatch[];
  identical: boolean;
}

/**
 * 逐格核对“解码包还原”与“原工程同矩形渲染”的像素（同尺寸）。
 * 以 bakeRegionCells 得到的烘焙格（= 包构建输入）作为原图基准；
 * 解码包每格经朝向还原后与之逐字节比较。
 */
export function compareDecodedPackToProject(
  decoded: DecodedScenePack,
  baked: BakeResult,
): PackPixelCompareResult {
  const { rect, tilePx } = baked;
  const mismatches: CellPixelMismatch[] = [];
  let matched = 0;
  for (let iy = 0; iy < rect.h; iy++) {
    for (let ix = 0; ix < rect.w; ix++) {
      const cellX = rect.x + ix;
      const cellY = rect.y + iy;
      const original = baked.cells[iy * rect.w + ix];
      let got: Uint8Array | null;
      try {
        got = decodedCellRgba(decoded, cellX, cellY);
      } catch (e) {
        mismatches.push({ cellX, cellY, reason: (e as Error).message });
        continue;
      }
      if (original.empty) {
        if (got !== null) mismatches.push({ cellX, cellY, reason: '原图空格但包内非空' });
        else matched++;
        continue;
      }
      if (got === null) {
        mismatches.push({ cellX, cellY, reason: '原图非空但包内为空' });
        continue;
      }
      const want = original.rgba as Uint8Array;
      if (got.length !== tilePx * tilePx * 4) {
        mismatches.push({ cellX, cellY, reason: '尺寸不符' });
        continue;
      }
      let equal = true;
      for (let k = 0; k < want.length; k++) {
        if (want[k] !== got[k]) {
          equal = false;
          break;
        }
      }
      if (equal) matched++;
      else mismatches.push({ cellX, cellY, reason: '像素不一致' });
    }
  }
  return {
    totalCells: rect.w * rect.h,
    matched,
    mismatches,
    identical: mismatches.length === 0,
  };
}

export interface LayoutCandidate {
  mode: PackLayoutMode;
  built: BuiltScenePack;
  decoded: DecodedScenePack;
  compare: PackPixelCompareResult;
}

export interface PackCandidate {
  rect: RegionRect;
  tilePx: number;
  sourceSignature: string;
  baked: BakeResult;
  /** 用于下载/预览的人工选定组织。 */
  selected: LayoutCandidate;
  /** 备选组织的字节与核对信息（仅用于对比展示）。 */
  alternate: LayoutCandidate;
  /** 由备选组织的字节账单导出的完整量化对照表。 */
  comparison: PackLayoutComparison;
  renderedLayerIds: string[];
}

export interface PackLayoutComparison {
  tileSize: number;
  cellCount: number;
  emptyCells: number;
  distinctRawTiles: number;
  distinctCanonicalTiles: number;
  materialized: PackByteAccounting;
  orientation: PackByteAccounting;
  /** 按“图像+格流净字节”判定更小者（题目关心的“节省方向”）。 */
  smallerByNet: PackLayoutMode;
  /** 按“含清单完整包总量”判定更小者（如实列出）。 */
  smallerByTotal: PackLayoutMode;
}

function makeCandidate(
  mode: PackLayoutMode,
  baked: BakeResult,
  rect: RegionRect,
): LayoutCandidate {
  const built = buildScenePack(baked.cells, rect, baked.tilePx, mode);
  const decoded = decodeScenePack(built.container);
  const compare = compareDecodedPackToProject(decoded, baked);
  return { mode, built, decoded, compare };
}

/**
 * 一次构建“完整候选”：两种组织都烘焙编码→解码→逐格核对，
 * 并汇总完整量化对照。任一组织核对不通过都会抛错（不会产出可下载候选）。
 */
export function preparePackCandidate(
  project: ProjectData,
  atlas: AtlasSource,
  rect: RegionRect,
  tilePx: number,
  selectedMode: PackLayoutMode,
  signature: string,
): PackCandidate {
  const baked = bakeRegionCells(project, atlas, rect, tilePx);
  const materialized = makeCandidate('materialized', baked, rect);
  const orientation = makeCandidate('orientation', baked, rect);
  for (const c of [materialized, orientation]) {
    if (!c.compare.identical) {
      throw new Error(
        `组织 ${c.mode} 候选核对失败：${c.compare.mismatches.length} 格与烘焙原图不一致`,
      );
    }
  }
  const selected = selectedMode === 'orientation' ? orientation : materialized;
  const alternate = selectedMode === 'orientation' ? materialized : orientation;
  const m = materialized.built.accounting;
  const o = orientation.built.accounting;
  const comparison: PackLayoutComparison = {
    tileSize: baked.tilePx,
    cellCount: baked.rect.w * baked.rect.h,
    emptyCells: m.emptyCells,
    distinctRawTiles: materialized.built.manifest.tileCount,
    distinctCanonicalTiles: orientation.built.manifest.tileCount,
    materialized: m,
    orientation: o,
    smallerByNet:
      m.imageBytes + m.cellStreamBytes <= o.imageBytes + o.cellStreamBytes
        ? 'materialized'
        : 'orientation',
    smallerByTotal: m.containerBytes <= o.containerBytes ? 'materialized' : 'orientation',
  };
  return {
    rect,
    tilePx: baked.tilePx,
    sourceSignature: signature,
    baked,
    selected,
    alternate,
    comparison,
    renderedLayerIds: baked.renderedLayerIds,
  };
}
