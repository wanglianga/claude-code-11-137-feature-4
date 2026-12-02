import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../editor/useStore';
import { Modal } from './Modal';
import { Icon } from './Icon';
import { SceneModel } from '../core/model';
import type { RegionRect } from '../core/types';
import {
  type PackLayoutMode,
  ORIENTATION_LABELS,
  ORIENTATION_CODES,
  buildFlipCrossoverExperiment,
} from '../core/scenePack';
import { renderDecodedPackRegion, type PackCandidate } from '../render/scenePackBake';

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function layoutName(mode: PackLayoutMode): string {
  return mode === 'orientation' ? '朝向组织（2B 索引 + 1B 朝向）' : '物化组织（2B 索引）';
}

/** 截断解码错误细节：只保留包内 pitch，不偷读原工程。 */
const PREVIEW_TILE_PX = 24;

export function ScenePackDialog() {
  const store = useStore();
  const bounds = store.model?.contentBounds();
  const initial: RegionRect = bounds
    ? { x: bounds.minX, y: bounds.minY, w: bounds.maxX - bounds.minX + 1, h: bounds.maxY - bounds.minY + 1 }
    : { x: 0, y: 0, w: 16, h: 16 };

  const [rect, setRect] = useState<RegionRect>(initial);
  const [mode, setMode] = useState<PackLayoutMode>('orientation');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedCell, setSelectedCell] = useState<{ x: number; y: number } | null>(null);
  const previewRef = useRef<HTMLCanvasElement | null>(null);

  const candidate: PackCandidate | null = store.packCandidate;
  const normalized = SceneModel.normalizeRect(rect);
  const rectValid = normalized !== null && normalized.w * normalized.h <= 16384;

  // “旧包待重建”：候选存在，但当前工程内容（图集/映射/图层）或所选矩形/组织与该候选不符。
  const stale = useMemo(() => {
    if (!candidate) return false;
    const regionChanged =
      !normalized ||
      normalized.x !== candidate.rect.x ||
      normalized.y !== candidate.rect.y ||
      normalized.w !== candidate.rect.w ||
      normalized.h !== candidate.rect.h;
    const modeChanged = candidate.selected.mode !== mode;
    return regionChanged || modeChanged || store.isPackStale(candidate, mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidate, mode, normalized?.x, normalized?.y, normalized?.w, normalized?.h, store.version]);
  const downloadReady = !!candidate && !stale && candidate.selected.mode === mode;

  // 预览只读取“已解码的场景包”，绝不使用原工程图集。
  useEffect(() => {
    const canvas = previewRef.current;
    if (!canvas || !candidate) return;
    try {
      renderDecodedPackRegion(canvas, candidate.selected.decoded, PREVIEW_TILE_PX);
    } catch (e) {
      console.error(e);
    }
  }, [candidate]);

  const setField = (k: keyof RegionRect, raw: string) => {
    const v = Number(raw);
    setRect((r) => ({ ...r, [k]: v }));
    setSelectedCell(null);
  };

  const useBounds = () => {
    const b = store.model?.contentBounds();
    if (b) {
      setRect({ x: b.minX, y: b.minY, w: b.maxX - b.minX + 1, h: b.maxY - b.minY + 1 });
      setSelectedCell(null);
    }
  };

  const doBuild = () => {
    if (!rectValid || !normalized) {
      setError('矩形无效：宽高必须为正整数，坐标可为负，且总格数 ≤ 16384。');
      return;
    }
    setBusy(true);
    setError(null);
    setSelectedCell(null);
    try {
      const res = store.buildScenePack(normalized, mode);
      if (!res.ok) setError(res.error ?? '打包失败');
      else store.showToast('已生成完整候选：两种组织均完成解码逐格核对，可下载', 'ok');
    } finally {
      setBusy(false);
    }
  };

  const doDownload = () => {
    if (!candidate || !downloadReady) return;
    const bytes = candidate.selected.built.container;
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const r = candidate.rect;
    a.download = `scene_pack_${candidate.selected.mode}_x${r.x}_y${r.y}_${r.w}x${r.h}.tlspk`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    store.showToast(`已下载场景包：${layoutName(candidate.selected.mode)}，${fmtBytes(bytes.length)}`, 'ok');
  };

  const onPreviewClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!candidate) return;
    const rectEl = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - rectEl.left) * (e.currentTarget.width / rectEl.width);
    const py = (e.clientY - rectEl.top) * (e.currentTarget.height / rectEl.height);
    const ix = Math.floor(px / PREVIEW_TILE_PX);
    const iy = Math.floor(py / PREVIEW_TILE_PX);
    const cr = candidate.selected.decoded.region;
    if (ix < 0 || iy < 0 || ix >= candidate.selected.decoded.width || iy >= candidate.selected.decoded.height) return;
    setSelectedCell({ x: cr.x + ix, y: cr.y + iy });
  };

  const cellInfo = useMemo(() => {
    if (!candidate || !selectedCell) return null;
    const d = candidate.selected.decoded;
    const ix = selectedCell.x - d.region.x;
    const iy = selectedCell.y - d.region.y;
    if (ix < 0 || iy < 0 || ix >= d.width || iy >= d.height) return null;
    const cell = d.cells[iy * d.width + ix];
    return {
      x: selectedCell.x,
      y: selectedCell.y,
      index: cell.index,
      empty: cell.index === 0,
      orientation: cell.orientation,
      tileHash: cell.index > 0 ? d.manifest.tiles[cell.index - 1].h : null,
      storedTileIndex: cell.index,
    };
  }, [candidate, selectedCell]);

  const cmp = candidate?.comparison;

  return (
    <Modal
      title="场景包（轻量烘焙包 · 独立读取预览 · 逐格核对）"
      onClose={() => store.setModal(null)}
      wide
      footer={
        <>
          <span style={{ marginRight: 'auto', fontSize: 11.5, color: stale ? 'var(--warn)' : 'var(--text-faint)' }}>
            {candidate
              ? `${layoutName(candidate.selected.mode)} · ${candidate.rect.w}×${candidate.rect.h} 格 · ${fmtBytes(candidate.selected.built.container.length)}${
                  downloadReady ? ' · 候选与当前一致，可下载' : ' · 已过期，请重新打包'
                }`
              : '尚未生成候选（打包先生成完整候选，再允许下载）'}
          </span>
          <button className="btn" onClick={() => store.setModal(null)}>关闭</button>
          <button className="btn" disabled={!downloadReady || busy} onClick={doDownload}>
            <Icon name="package" /> 下载场景包
          </button>
        </>
      }
    >
      <div className="export-layout">
        <div>
          <div className="export-preview" style={{ alignItems: 'flex-start' }}>
            {candidate ? (
              <canvas
                ref={previewRef}
                onClick={onPreviewClick}
                style={{ cursor: 'crosshair' }}
                title="点击任意格查看物理索引与朝向（预览仅来自导出包字节）"
              />
            ) : (
              <div className="inspect-empty" style={{ textAlign: 'center' }}>
                预览只读取“已生成的场景包”内容，不从原工程图集偷图。<br />
                填写矩形与组织后点「生成候选」，这里会显示解码包还原的画面。
              </div>
            )}
          </div>

          {cellInfo && (
            <div className="verify-box" style={{ background: 'rgba(0,0,0,.2)' }}>
              <div className="v-title" style={{ color: 'var(--text-dim)' }}>
                格 ({cellInfo.x},{cellInfo.y}) 物理读取
              </div>
              <div style={{ fontFamily: 'var(--mono)', fontSize: 11.5, lineHeight: 1.7 }}>
                {cellInfo.empty ? (
                  <>索引 0 · 空格（无贴片，朝向 {cellInfo.orientation}）</>
                ) : (
                  <>
                    物理索引 <strong>{cellInfo.index}</strong>（非零 16 位） · 朝向{' '}
                    <strong>{cellInfo.orientation}</strong>（{ORIENTATION_LABELS[cellInfo.orientation]} /
                    {ORIENTATION_CODES[cellInfo.orientation]}）· 存储图块哈希 {cellInfo.tileHash}
                    {candidate?.selected.decoded.manifest.layout === 'orientation' && cellInfo.orientation !== 0
                      ? ' · 读取时施加翻转'
                      : ''}
                  </>
                )}
              </div>
            </div>
          )}

          {candidate && (
            <div className={`verify-box ${stale ? 'fail' : 'pass'}`} style={{ marginTop: 10 }}>
              <div className="v-title">
                <Icon name={stale ? 'close' : 'check'} />
                {stale ? '旧包待重建' : `候选逐格核对通过：${candidate.selected.compare.matched}/${candidate.selected.compare.totalCells} 格像素一致`}
              </div>
              <div style={{ color: 'var(--text-dim)' }}>
                {stale
                  ? '图集 / 映射 / 图层内容 / 区域或组织已改变，当前候选已过期。请重新「生成候选」后再下载；旧包不会被静默复用。'
                  : `已解码导出包（${layoutName(candidate.selected.mode)}）并与烘焙原图按 ${candidate.tilePx}px/格逐字节比对；备选组织也完成同样核对。参与烘焙的可见层：${candidate.renderedLayerIds.length} 层，隐藏层不打包。`}
              </div>
            </div>
          )}
        </div>

        <div>
          <div className="form-row">
            <label>起点 X</label>
            <input className="num-input" type="number" value={rect.x} onChange={(e) => setField('x', e.target.value)} />
            <label>起点 Y</label>
            <input className="num-input" type="number" value={rect.y} onChange={(e) => setField('y', e.target.value)} />
          </div>
          <div className="form-row">
            <label>宽度(格)</label>
            <input className="num-input" type="number" min={1} value={rect.w} onChange={(e) => setField('w', e.target.value)} />
            <label>高度(格)</label>
            <input className="num-input" type="number" min={1} value={rect.h} onChange={(e) => setField('h', e.target.value)} />
          </div>
          <div className="form-row">
            <button className="btn" onClick={useBounds}>取全部内容范围</button>
            <button className="btn" onClick={() => { setRect({ x: 0, y: 0, w: 16, h: 1 }); setSelectedCell(null); }}>16 格示例</button>
            <button className="btn" onClick={() => { setRect({ x: 0, y: 0, w: 32, h: 4 }); setSelectedCell(null); }}>128 格示例</button>
          </div>
          <div className="form-row">
            <label>每格组织</label>
            <div className="seg">
              <button className={mode === 'materialized' ? 'active' : ''} onClick={() => setMode('materialized')} title="每格 2 字节索引，朝向物化进图像">
                物化 2B
              </button>
              <button className={mode === 'orientation' ? 'active' : ''} onClick={() => setMode('orientation')} title="每格 2B 索引 + 1B 朝向，共享翻转等价图">
                朝向 3B
              </button>
            </div>
          </div>

          <div className="form-row" style={{ marginTop: 4 }}>
            <button className="btn primary" disabled={!rectValid || busy} onClick={doBuild} style={{ flex: 1, justifyContent: 'center' }}>
              <Icon name="package" /> {busy ? '正在打包…' : '生成候选'}
            </button>
          </div>
          {!rectValid && (
            <div className="verify-box fail" style={{ marginTop: 4 }}>
              矩形无效：宽高必须是正整数且总格数 ≤ 16384。
            </div>
          )}
          {error && (
            <div className="verify-box fail" style={{ marginTop: 4 }}>{error}</div>
          )}

          {cmp && (
            <div className="verify-box" style={{ background: 'rgba(0,0,0,.2)' }}>
              <div className="v-title" style={{ color: 'var(--text-dim)' }}>两种组织字节对照（{cmp.cellCount} 格 · {cmp.tileSize}px 贴片）</div>
              <table className="pack-table">
                <thead>
                  <tr><th>项目</th><th>物化 2B</th><th>朝向 3B</th></tr>
                </thead>
                <tbody>
                  <tr><td>图像字节</td><td>{cmp.materialized.imageBytes}</td><td>{cmp.orientation.imageBytes}</td></tr>
                  <tr><td>格流字节</td><td>{cmp.materialized.cellStreamBytes}</td><td>{cmp.orientation.cellStreamBytes}</td></tr>
                  <tr className="net"><td>净字节(图+流)</td>
                    <td>{cmp.materialized.imageBytes + cmp.materialized.cellStreamBytes}</td>
                    <td>{cmp.orientation.imageBytes + cmp.orientation.cellStreamBytes}</td>
                  </tr>
                  <tr><td>清单字节</td><td>{cmp.materialized.manifestBytes}</td><td>{cmp.orientation.manifestBytes}</td></tr>
                  <tr className="net"><td>完整包总量</td><td>{cmp.materialized.containerBytes}</td><td>{cmp.orientation.containerBytes}</td></tr>
                  <tr><td>物理贴片数</td><td>{cmp.distinctRawTiles}</td><td>{cmp.distinctCanonicalTiles}</td></tr>
                </tbody>
              </table>
              <div style={{ color: 'var(--text-dim)', marginTop: 6 }}>
                空格 {cmp.emptyCells} 格 · 按净字节更省：<strong>{cmp.smallerByNet === 'materialized' ? '物化 2B' : '朝向 3B'}</strong>
                {' '}· 按完整包总量更省：<strong>{cmp.smallerByTotal === 'materialized' ? '物化 2B' : '朝向 3B'}</strong>。
                朝向 3B 每格多 1 字节但图像更少；格数变化会翻转哪个更省（见下方对照实验）。
              </div>
            </div>
          )}

          <div className="verify-box" style={{ background: 'rgba(0,0,0,.2)', marginTop: 10 }}>
            <div className="v-title" style={{ color: 'var(--text-dim)' }}>规则</div>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--text-dim)', fontSize: 11.5, lineHeight: 1.7 }}>
              <li>仅打包每格“可见层合成结果”的同尺寸 RGBA；重叠层首次在格内合成。</li>
              <li>空格索引 0；物理贴片非零 16 位索引；索引超范围拒绝、不截断。</li>
              <li>朝向仅恒等/水平/垂直/两者，禁止用 90° 旋转冒充翻转。</li>
              <li>归并按完整像素变换判等：哈希后仍逐字节核对，拒绝只换颜色/部分透明/旋转误并。</li>
              <li>地形身份、16 项映射与撤销历史仍在原工程，不被压平。</li>
            </ul>
          </div>
        </div>
      </div>

      <FlipCrossoverPanel />
    </Modal>
  );
}

/** 16 格 vs 128 格：非对称 4×4 与其水平镜像、自身对称图、空格、重复贴片的净字节对照。 */
function FlipCrossoverPanel() {
  const exp = useMemo(() => buildFlipCrossoverExperiment(), []);
  return (
    <div className="verify-box" style={{ background: 'rgba(0,0,0,.2)', marginTop: 14 }}>
      <div className="v-title" style={{ color: 'var(--text-dim)' }}>
        对照实验：非对称 4×4 图 + 水平镜像，出现在 16 格与 128 格场景
      </div>
      <table className="pack-table" style={{ marginTop: 8 }}>
        <thead>
          <tr>
            <th>场景</th>
            <th>物化 图像/格流/净</th>
            <th>朝向 图像/格流/净</th>
            <th>净更省</th>
            <th>完整包 物化/朝向</th>
            <th>总量更省</th>
          </tr>
        </thead>
        <tbody>
          {exp.scenes.map((s) => (
            <tr key={s.cellCount}>
              <td>{s.cellCount} 格</td>
              <td>
                {s.materialized.accounting.imageBytes} / {s.materialized.accounting.cellStreamBytes} /{' '}
                <strong>{s.netBytes.materialized}</strong>
              </td>
              <td>
                {s.orientation.accounting.imageBytes} / {s.orientation.accounting.cellStreamBytes} /{' '}
                <strong>{s.netBytes.orientation}</strong>
              </td>
              <td className={s.smallerByNet === 'orientation' ? 'hi' : ''}>
                {s.smallerByNet === 'materialized' ? '物化 2B' : '朝向 3B'}
              </td>
              <td>{s.totalBytes.materialized} / {s.totalBytes.orientation}</td>
              <td className={s.smallerByTotal === 'orientation' ? 'hi' : ''}>
                {s.smallerByTotal === 'materialized' ? '物化 2B' : '朝向 3B'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ color: 'var(--text-dim)', marginTop: 8, fontSize: 11.5, lineHeight: 1.7 }}>
        {exp.explanation}
        <br />
        原始不同贴片 {exp.distinctRawTiles} 张（非对称图 A、其水平镜像 B、自身对称图 S），
        翻转规范形仅 {exp.distinctCanonicalTiles} 张（A/B 共享，S 自成一类）。清单另列并计入完整包总量。
      </div>
    </div>
  );
}
