import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOrientation,
  buildScenePack,
  buildFlipCrossoverExperiment,
  canonicalizeTile,
  decodeScenePack,
  decodedCellRgba,
  verifyDecodedMatchesOriginal,
  type CellInput,
} from '../src/core/scenePack';

const SIZE = 4;

/** 一张非对称 4×4 RGBA（水平/垂直翻转都不同；含一处部分透明）。 */
function asym(): Uint8Array {
  const o = new Uint8Array(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = (y * SIZE + x) * 4;
      o[i] = 16 + x * 60;
      o[i + 1] = 10 + y * 60;
      o[i + 2] = 30 + ((x * 5 + y * 3) % 7) * 20;
      o[i + 3] = x === 0 && y === SIZE - 1 ? 128 : 255;
    }
  }
  return o;
}

/** 复制 A 但只换一个颜色通道（像素部分相似，不应被误并）。 */
function recolor(a: Uint8Array): Uint8Array {
  const b = new Uint8Array(a);
  b[0] = (b[0] + 128) & 0xff;
  return b;
}

/** 90° 旋转（不在翻转轨道内）。 */
function rot90(src: Uint8Array): Uint8Array {
  const o = new Uint8Array(src.length);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const di = (x * SIZE + (SIZE - 1 - y)) * 4;
      const si = (y * SIZE + x) * 4;
      o.set(src.subarray(si, si + 4), di);
    }
  }
  return o;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function cells(...rs: Array<Uint8Array | null>): CellInput[] {
  return rs.map((r) => (r === null ? { empty: true } : { empty: false, rgba: r }));
}

test('朝向是纯翻转：规范形还原原图，镜像共享，90° 不并入', () => {
  const A = asym();
  const B = applyOrientation(A, SIZE, 1);
  const ca = canonicalizeTile(A, SIZE);
  const cb = canonicalizeTile(B, SIZE);
  assert.ok(same(ca.canonical, cb.canonical), '镜像与原图规范形应相同');
  assert.ok(same(applyOrientation(ca.canonical, SIZE, ca.orientation), A), '规范形+朝向应还原');
  const cr = canonicalizeTile(rot90(A), SIZE);
  assert.ok(!same(cr.canonical, ca.canonical), '90° 旋转不得被误并');
  // 只换颜色也不得并入。
  const cc = canonicalizeTile(recolor(A), SIZE);
  assert.ok(!same(cc.canonical, ca.canonical), '只换颜色不得被误并');
  // 四种朝向在非对称图上互异。
  const set = new Set<string>();
  for (const o of [0, 1, 2, 3] as const) set.add([...applyOrientation(A, SIZE, o)].join(','));
  assert.equal(set.size, 4);
});

test('物化组织按原始字节去重：镜像各存一份；朝向组织共享翻转图并记录朝向', () => {
  const A = asym();
  const B = applyOrientation(A, SIZE, 1);
  const input = cells(A, B, null, A, A);
  const rect = { x: 0, y: 0, w: input.length, h: 1 };

  const mat = buildScenePack(input, rect, SIZE, 'materialized');
  assert.equal(mat.manifest.tileCount, 2, '物化：A、B 两个物理贴片');
  assert.equal(mat.accounting.cellStreamBytes, 5 * 2, '物化格流 2B/格');
  assert.equal(mat.accounting.imageBytes, 2 * SIZE * SIZE * 4);

  const ori = buildScenePack(input, rect, SIZE, 'orientation');
  assert.equal(ori.manifest.tileCount, 1, '朝向：共享 1 个规范贴片');
  assert.equal(ori.accounting.cellStreamBytes, 5 * 3, '朝向格流 3B/格');
  assert.equal(ori.accounting.imageBytes, SIZE * SIZE * 4);

  // 朝向组织里 B 的格朝向必须是水平翻转(1)。
  const decoded = decodeScenePack(ori.container);
  assert.equal(decoded.cells[1].orientation, 1);
  assert.ok(same(decodedCellRgba(decoded, 1, 0)!, B), '读取器施加翻转后应还原 B');
});

test('完整包总量 = 固定开销 + 清单 + 图像 + 格流；空格索引 0', () => {
  const A = asym();
  const input = cells(A, null, A, applyOrientation(A, SIZE, 2));
  const rect = { x: 0, y: 0, w: input.length, h: 1 };
  for (const mode of ['materialized', 'orientation'] as const) {
    const built = buildScenePack(input, rect, SIZE, mode);
    const a = built.accounting;
    assert.equal(
      a.fixedOverheadBytes + a.manifestBytes + a.imageBytes + a.cellStreamBytes,
      a.containerBytes,
      `${mode} 总量应为各部分之和`,
    );
    const decoded = decodeScenePack(built.container);
    assert.equal(decoded.cells[1].index, 0, '空格索引必须为 0');
    assert.ok(verifyDecodedMatchesOriginal(decoded, input, SIZE).identical);
  }
});

test('16 格与 128 格：净字节(图+流)节省方向随格数翻转', () => {
  const exp = buildFlipCrossoverExperiment();
  const s16 = exp.scenes.find((s) => s.cellCount === 16)!;
  const s128 = exp.scenes.find((s) => s.cellCount === 128)!;
  // 非对称图 + 水平镜像：A/B 共享规范形但物化各存一份。
  assert.equal(exp.distinctRawTiles, 3);
  assert.equal(exp.distinctCanonicalTiles, 2);
  // 16 格：固定省下的图像字节 > 每格 +1 字节 → 朝向更省。
  assert.equal(s16.smallerByNet, 'orientation', `16 格净字节应朝向更省，实际 ${s16.smallerByNet}`);
  // 128 格：每格 +1 字节累计超过固定图像节省 → 物化更省。
  assert.equal(s128.smallerByNet, 'materialized', `128 格净字节应物化更省，实际 ${s128.smallerByNet}`);
  // 数字层面核对：16 格图像差 64B、格流差 16B；128 格图像差 64B、格流差 128B。
  const imgDiff16 = s16.netBytes.materialized - s16.netBytes.orientation;
  const imgDiff128 = s128.netBytes.materialized - s128.netBytes.orientation;
  assert.equal(imgDiff16, 64 - 16, '16 格净差应为 64(图像)−16(格流差异)');
  assert.equal(imgDiff128, 64 - 128, '128 格净差应为 64(图像)−128(格流差异)');
});

test('读取器拒绝：截断、非法朝向、索引超范围、清单缺图；且不截断', () => {
  const A = asym();
  const input = cells(A, applyOrientation(A, SIZE, 1), A);
  const built = buildScenePack(input, { x: 0, y: 0, w: 3, h: 1 }, SIZE, 'orientation');
  const c = built.container;

  const manifestLen = c[8] | (c[9] << 8) | (c[10] << 16) | (c[11] << 24);
  const manifest = JSON.parse(new TextDecoder().decode(c.subarray(12, 12 + manifestLen)));
  const streamStart = 8 + 4 + manifestLen + manifest.imageBytes;

  assert.throws(() => decodeScenePack(c.slice(0, c.length - 1)), /长度不符|截断/, '截断应拒绝');

  const badOri = new Uint8Array(c);
  badOri[streamStart + 2] = 7;
  assert.throws(() => decodeScenePack(badOri), /朝向非法/, '非法朝向应拒绝');

  const badIdx = new Uint8Array(c);
  badIdx[streamStart] = 0xff;
  badIdx[streamStart + 1] = 0xff;
  assert.throws(() => decodeScenePack(badIdx), /索引.*超出范围|不截断/, '超范围索引应拒绝');

  // 清单缺图：把 imageBytes 改为 0（有图块却声明 0 字节）。
  const badManifest = { ...manifest, imageBytes: 0 };
  const enc = new TextEncoder().encode(JSON.stringify(badManifest));
  const tail = c.subarray(12 + manifestLen);
  const out = new Uint8Array(12 + enc.length + tail.length);
  out.set(c.subarray(0, 8), 0);
  out[8] = enc.length & 0xff;
  out[9] = (enc.length >>> 8) & 0xff;
  out[10] = (enc.length >>> 16) & 0xff;
  out[11] = (enc.length >>> 24) & 0xff;
  out.set(enc, 12);
  out.set(tail, 12 + enc.length);
  assert.throws(() => decodeScenePack(out), /缺图|不符|尺寸|字节/, '清单缺图/尺寸不符应拒绝');
});
