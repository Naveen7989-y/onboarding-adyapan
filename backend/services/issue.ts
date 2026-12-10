import { createHash } from "node:crypto";
import { BlendMode, PDFDocument, concatTransformationMatrix, popGraphicsState, pushGraphicsState, rgb } from "pdf-lib";
import { Problem, requireThat } from "./db";
import { loadHrStamp, type HrStamp } from "./hr-stamp";
import type { Invitation } from "@shared/model";
import { getDocument, ImageKind, OPS, Util } from "pdfjs-dist/legacy/build/pdf.mjs";

type Box = { x: number; y: number; right: number; upper: number };
type TextWord = Box & { text: string };
type TextLine = Box & { text: string; words: TextWord[] };
type ImageGraphic = { id: string; box: Box; ctm: number[] };
type PageGraphics = { images: ImageGraphic[]; paths: Box[] };
type DecodedImage = { width: number; height: number; kind?: number; data?: Uint8Array | Uint8ClampedArray };
type PdfPage = Awaited<ReturnType<Awaited<ReturnType<typeof getDocument>["promise"]>["getPage"]>>;

const isDecoration = (text: string) => /^[_.\-\u2014\u2013\s]+$/.test(text);

function boxesOverlap(a: Box, b: Box) {
  return a.x < b.right && a.right > b.x && a.y < b.upper && a.upper > b.y;
}

function stampInkBox(
  x: number,
  y: number,
  size: { width: number; height: number },
  ink: HrStamp["ink"],
): Box {
  return {
    x: x + ink.left * size.width,
    right: x + ink.right * size.width,
    y: y + ink.bottom * size.height,
    upper: y + ink.top * size.height,
  };
}

function fitsWithin(box: Box, width: number, height: number) {
  return box.x >= 0 && box.right <= width && box.y >= 0 && box.upper <= height;
}

function groupLines(words: TextWord[], rowTolerance: number, wordGap: number): TextLine[] {
  const sorted = [...words].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: TextWord[][] = [];
  for (const w of sorted) {
    const row = rows.find(r => Math.abs(r[0].y - w.y) <= rowTolerance);
    if (row) row.push(w);
    else rows.push([w]);
  }
  const segments: TextLine[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    let cur: TextLine | null = null;
    for (const w of row) {
      if (cur && w.x - cur.right <= wordGap) {
        cur.words.push(w);
        cur.y = Math.min(cur.y, w.y);
        cur.right = Math.max(cur.right, w.right);
        cur.upper = Math.max(cur.upper, w.upper);
      } else {
        if (cur) {
          cur.text = cur.words.map(item => item.text).join(" ");
          segments.push(cur);
        }
        cur = { text: w.text, x: w.x, y: w.y, right: w.right, upper: w.upper, words: [w] };
      }
    }
    if (cur) {
      cur.text = cur.words.map(item => item.text).join(" ");
      segments.push(cur);
    }
  }
  return segments;
}

function transformRect(
  ctm: number[],
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  viewHeight: number,
): Box | null {
  if (![minX, minY, maxX, maxY].every(Number.isFinite)) return null;
  const corners = [
    [minX, minY],
    [minX, maxY],
    [maxX, minY],
    [maxX, maxY],
  ].map(([px, py]) => {
    const vx = ctm[0] * px + ctm[2] * py + ctm[4];
    const top = ctm[1] * px + ctm[3] * py + ctm[5];
    return [vx, viewHeight - top];
  });
  const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]);
  return {
    x: Math.min(...xs),
    right: Math.max(...xs),
    y: Math.min(...ys),
    upper: Math.max(...ys),
  };
}

async function extractGraphicBoxes(
  page: PdfPage,
  view: { transform: number[]; width: number; height: number },
): Promise<PageGraphics> {
  const images: ImageGraphic[] = [];
  const paths: Box[] = [];
  try {
    const opList = await page.getOperatorList();
    const stack: number[][] = [];
    let ctm = [...view.transform];
    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];
      if (fn === OPS.save) {
        stack.push([...ctm]);
      } else if (fn === OPS.restore) {
        ctm = stack.pop() ?? [...view.transform];
      } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
        ctm = Util.transform(ctm, args as number[]);
      } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
        const box = transformRect(ctm, 0, 0, 1, 1, view.height);
        if (box && box.right > box.x && box.upper > box.y) {
          images.push({ id: typeof args?.[0] === "string" ? args[0] : "", box, ctm: [...ctm] });
        }
      } else if (fn === OPS.constructPath && Array.isArray(args)) {
        const op = args[0];
        const minMax = args[2] as ArrayLike<number> | null | undefined;
        if (op === OPS.endPath || op === OPS.clip || op === OPS.eoClip || !minMax || minMax.length < 4) continue;
        const box = transformRect(ctm, minMax[0], minMax[1], minMax[2], minMax[3], view.height);
        if (box && box.right > box.x && box.upper > box.y) paths.push(box);
      }
    }
  } catch {
    // Operator inspection is best-effort; text placement continues if unavailable.
  }
  return { images, paths };
}

function readPdfImage(page: PdfPage, id: string): Promise<DecodedImage | null> {
  if (!id) return Promise.resolve(null);
  return Promise.race([
    new Promise<DecodedImage | null>(resolve => {
      try {
        page.objs.get(id, (obj: DecodedImage) => resolve(obj ?? null));
      } catch {
        resolve(null);
      }
    }),
    new Promise<null>(resolve => setTimeout(() => resolve(null), 1500)),
  ]);
}

function samplePixel(img: DecodedImage, ix: number, iy: number): { luma: number; spread: number } {
  const { width, height, kind, data } = img;
  if (!data || ix < 0 || ix >= width || iy < 0 || iy >= height) return { luma: 255, spread: 0 };
  if (kind === ImageKind.RGBA_32BPP || data.length === width * height * 4) {
    const p = (iy * width + ix) * 4;
    if (data[p + 3] < 32) return { luma: 255, spread: 0 };
    const r = data[p], g = data[p + 1], b = data[p + 2];
    return { luma: 0.299 * r + 0.587 * g + 0.114 * b, spread: Math.max(r, g, b) - Math.min(r, g, b) };
  }
  if (kind === ImageKind.RGB_24BPP || data.length === width * height * 3) {
    const p = (iy * width + ix) * 3;
    const r = data[p], g = data[p + 1], b = data[p + 2];
    return { luma: 0.299 * r + 0.587 * g + 0.114 * b, spread: Math.max(r, g, b) - Math.min(r, g, b) };
  }
  if (data.length === width * height) {
    return { luma: data[iy * width + ix], spread: 0 };
  }
  const stride = (width + 7) >> 3;
  const byte = data[iy * stride + (ix >> 3)];
  return { luma: ((byte >> (7 - (ix & 7))) & 1) === 1 ? 255 : 0, spread: 0 };
}

async function placeOnScannedPage(
  page: PdfPage,
  graphics: PageGraphics,
  view: { width: number; height: number },
  size: { width: number; height: number },
  ink: HrStamp["ink"],
  inset: number,
  s: number,
): Promise<{ x: number; y: number } | undefined> {
  const main = graphics.images.find(img =>
    img.id && img.box.right - img.box.x >= view.width * 0.5 && img.box.upper - img.box.y >= view.height * 0.4);
  if (!main) return undefined;
  const img = await readPdfImage(page, main.id);
  if (!img?.data || !img.width || !img.height) return undefined;

  const [a, b, c, d, e, f] = main.ctm;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-6) return undefined;

  const cols = 160;
  const rows = 224;
  const samples = Array.from({ length: rows }, (_, row) => {
    const vy = ((row + 0.5) / rows) * view.height;
    const top = view.height - vy;
    return Array.from({ length: cols }, (_, col) => {
      const vx = ((col + 0.5) / cols) * view.width;
      const dx = vx - e;
      const dy = top - f;
      const u = (d * dx - c * dy) / det;
      const v = (-b * dx + a * dy) / det;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) return { luma: 255, spread: 0 };
      return samplePixel(img, Math.floor(u * img.width), Math.floor((1 - v) * img.height));
    });
  });

  // Local 9x9 window (step 2) 80th-percentile of neutral pixels handles uneven phone shadows and glare.
  const white: boolean[][] = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, col) => {
      const cell = samples[r][col];
      if (cell.spread > 38 || cell.luma < 70) return false;
      const vals: number[] = [];
      for (let dr = -4; dr <= 4; dr += 2) {
        const rr = r + dr;
        if (rr < 0 || rr >= rows) continue;
        for (let dc = -4; dc <= 4; dc += 2) {
          const cc = col + dc;
          if (cc < 0 || cc >= cols) continue;
          const nb = samples[rr][cc];
          if (nb.spread <= 38 && nb.luma >= 70) vals.push(nb.luma);
        }
      }
      if (!vals.length) return false;
      vals.sort((x, y) => x - y);
      const localPaper = vals[Math.floor(vals.length * 0.8)];
      return localPaper - cell.luma < 22;
    }),
  );

  const whiteFraction = (box: Box) => {
    const c0 = Math.max(0, Math.floor((box.x / view.width) * cols));
    const c1 = Math.min(cols - 1, Math.floor((box.right / view.width) * cols));
    const r0 = Math.max(0, Math.floor((box.y / view.height) * rows));
    const r1 = Math.min(rows - 1, Math.floor((box.upper / view.height) * rows));
    let total = 0, clean = 0;
    for (let r = r0; r <= r1; r++) {
      for (let col = c0; col <= c1; col++) {
        total++;
        if (white[r][col]) clean++;
      }
    }
    return total ? clean / total : 0;
  };

  // Locate the paper bounding box inside phone photos (excluding colored desk edges).
  const cMidStart = Math.floor(cols * 0.12), cMidEnd = Math.floor(cols * 0.88);
  const rowIsPaper = (r: number) => {
    let cleanCols = 0;
    for (let col = cMidStart; col <= cMidEnd; col++) if (white[r][col]) cleanCols++;
    return cleanCols >= (cMidEnd - cMidStart + 1) * 0.35;
  };
  let paperBottomRow = 0;
  for (let r = 0; r < Math.floor(rows * 0.45); r++) {
    if (rowIsPaper(r)) { paperBottomRow = r; break; }
  }
  let paperTopRow = rows - 1;
  for (let r = rows - 1; r > Math.floor(rows * 0.55); r--) {
    if (rowIsPaper(r)) { paperTopRow = r; break; }
  }
  const rMidStart = Math.max(paperBottomRow + 4, Math.floor(rows * 0.1)), rMidEnd = Math.min(paperTopRow - 4, Math.floor(rows * 0.5));
  const colIsPaper = (col: number) => {
    let cleanRows = 0;
    for (let r = rMidStart; r <= rMidEnd; r++) if (white[r][col]) cleanRows++;
    return cleanRows >= Math.max(1, (rMidEnd - rMidStart + 1) * 0.35);
  };
  let paperLeftCol = 0;
  for (let col = 0; col < Math.floor(cols * 0.4); col++) {
    if (colIsPaper(col)) { paperLeftCol = col; break; }
  }
  let paperRightCol = cols - 1;
  for (let col = cols - 1; col > Math.floor(cols * 0.6); col--) {
    if (colIsPaper(col)) { paperRightCol = col; break; }
  }

  const paperBottomY = (paperBottomRow / rows) * view.height;
  const paperTopY = ((paperTopRow + 1) / rows) * view.height;
  const paperLeftX = (paperLeftCol / cols) * view.width;
  const paperRightX = ((paperRightCol + 1) / cols) * view.width;
  const paperW = Math.max(view.width * 0.5, paperRightX - paperLeftX);
  const paperH = Math.max(view.height * 0.5, paperTopY - paperBottomY);

  const inkW = (ink.right - ink.left) * size.width;
  const inkH = (ink.top - ink.bottom) * size.height;
  const sideMargin = Math.max(inset, 24 * s);

  // 1. Detect the right-column Acceptance stack ("For SR'S ADYAPAN..." / "HR Manager: ___" / "Date: ___").
  const sigC0 = Math.max(paperLeftCol, Math.floor(((paperLeftX + paperW * 0.50) / view.width) * cols));
  const sigC1 = Math.min(paperRightCol, Math.floor(((paperRightX - paperW * 0.03) / view.width) * cols));
  const sigR0 = Math.max(paperBottomRow + Math.floor(rows * 0.04), 0);
  const sigR1 = Math.min(paperTopRow, Math.floor(((paperBottomY + paperH * 0.44) / view.height) * rows));

  type ScanBand = { rMin: number; rMax: number; yMid: number; yBot: number; yTop: number; xMin: number; xMax: number };
  const bands: ScanBand[] = [];
  let cur: { rMin: number; rMax: number; cMin: number; cMax: number } | null = null;
  for (let r = sigR0; r <= sigR1; r++) {
    let dark = 0, cMin = cols, cMax = -1;
    for (let col = sigC0; col <= sigC1; col++) {
      if (!white[r][col]) {
        dark++;
        if (col < cMin) cMin = col;
        if (col > cMax) cMax = col;
      }
    }
    if (dark >= 3) {
      if (cur && r - cur.rMax <= 2) {
        cur.rMax = r;
        cur.cMin = Math.min(cur.cMin, cMin);
        cur.cMax = Math.max(cur.cMax, cMax);
      } else {
        if (cur) {
          bands.push({
            rMin: cur.rMin, rMax: cur.rMax,
            yBot: (cur.rMin / rows) * view.height,
            yTop: ((cur.rMax + 1) / rows) * view.height,
            yMid: ((cur.rMin + cur.rMax + 1) / 2 / rows) * view.height,
            xMin: (cur.cMin / cols) * view.width,
            xMax: ((cur.cMax + 1) / cols) * view.width,
          });
        }
        cur = { rMin: r, rMax: r, cMin, cMax };
      }
    }
  }
  if (cur) {
    bands.push({
      rMin: cur.rMin, rMax: cur.rMax,
      yBot: (cur.rMin / rows) * view.height,
      yTop: ((cur.rMax + 1) / rows) * view.height,
      yMid: ((cur.rMin + cur.rMax + 1) / 2 / rows) * view.height,
      xMin: (cur.cMin / cols) * view.width,
      xMax: ((cur.cMax + 1) / cols) * view.width,
    });
  }

  // Filter out tall blocks (paragraphs) — signature label lines are thin horizontal rows (< 4.5% of paper height).
  const lineBands = bands.filter(b => b.yTop - b.yBot <= paperH * 0.045);
  const minGap = paperH * 0.011, maxGap = paperH * 0.072;
  const placeOnHrBand = (hr: ScanBand, date?: ScanBand) => {
    const labelEnd = hr.xMin + paperW * 0.11;
    const rawLeft = Math.max(paperLeftX + paperW * 0.51, Math.min(labelEnd, paperRightX - sideMargin - inkW));
    const leftX = Math.min(rawLeft, paperRightX - sideMargin - inkW);
    const x = leftX - ink.left * size.width;
    const targetBottom = date ? Math.max(date.yTop + 1.5 * s, hr.yBot - 4 * s) : hr.yBot - 4 * s;
    const y = targetBottom - ink.bottom * size.height;
    const box = stampInkBox(x, y, size, ink);
    return fitsWithin(box, view.width, view.height) && box.y >= paperBottomY + 4 * s ? { x, y } : undefined;
  };

  for (let i = 0; i < lineBands.length; i++) {
    for (let j = i + 1; j < lineBands.length; j++) {
      const date = lineBands[i], hr = lineBands[j];
      const d1 = hr.yMid - date.yMid;
      if (d1 < minGap || d1 > maxGap || Math.abs(hr.xMin - date.xMin) > paperW * 0.12) continue;
      for (let k = j + 1; k < lineBands.length; k++) {
        const company = lineBands[k];
        const d2 = company.yMid - hr.yMid;
        if (d2 >= minGap && d2 <= maxGap && Math.abs(company.xMin - hr.xMin) <= paperW * 0.12) {
          const hit = placeOnHrBand(hr, date);
          if (hit) return hit;
        }
      }
    }
  }
  for (let i = 0; i < lineBands.length; i++) {
    for (let j = i + 1; j < lineBands.length; j++) {
      const date = lineBands[i], hr = lineBands[j];
      const d1 = hr.yMid - date.yMid;
      if (d1 >= minGap && d1 <= maxGap && Math.abs(hr.xMin - date.xMin) <= paperW * 0.12
        && hr.yMid >= paperBottomY + paperH * 0.10 && hr.xMin <= paperLeftX + paperW * 0.70) {
        const hit = placeOnHrBand(hr, date);
        if (hit) return hit;
      }
    }
  }

  // 2. Half-filled scan/photo: find lowest interior ink row inside the paper bounds.
  const cStart = Math.max(paperLeftCol + 2, Math.floor(cols * 0.08));
  const cEnd = Math.min(paperRightCol - 2, Math.floor(cols * 0.92));
  const minRow = Math.max(Math.floor(rows * 0.04), paperBottomRow + Math.floor(rows * 0.02));
  let lowestInkRow = -1;
  for (let r = minRow; r < Math.min(paperTopRow, Math.floor(rows * 0.96)); r++) {
    let dark = 0;
    for (let col = cStart; col <= cEnd; col++) if (!white[r][col]) dark++;
    if (dark >= Math.max(2, Math.floor((cEnd - cStart + 1) * 0.02))) {
      lowestInkRow = r;
      break;
    }
  }
  const lowestInkY = lowestInkRow >= 0 ? (lowestInkRow / rows) * view.height : paperTopY;
  const floorMargin = Math.max(inset, view.height * 0.04, paperBottomY + 8 * s);
  if (lowestInkY >= inkH + 20 * s + floorMargin) {
    const gap = Math.min(20 * s, Math.max(8 * s, (lowestInkY - floorMargin - inkH) * 0.25));
    const y = lowestInkY - gap - inkH - ink.bottom * size.height;
    const x = paperRightX - Math.max(sideMargin, 36 * s) - inkW - ink.left * size.width;
    const box = stampInkBox(x, y, size, ink);
    if (fitsWithin(box, view.width, view.height) && whiteFraction(box) >= 0.95) {
      return { x, y };
    }
  }

  // 3. Fallback: prefer the HR signature band inside the lower-right of the paper before lower margin.
  const tryZone = (yMin: number, yMax: number, minClean: number, pickBest = false) => {
    const xRight = paperRightX - sideMargin - inkW;
    const xLeft = Math.max(paperLeftX + sideMargin, paperLeftX + paperW * 0.45);
    let best: { x: number; y: number; score: number } | undefined;
    for (let targetY = yMin; targetY <= yMax; targetY += 8 * s) {
      for (let leftX = xRight; leftX >= xLeft; leftX -= 14 * s) {
        const x = leftX - ink.left * size.width;
        const y = targetY - ink.bottom * size.height;
        const box = stampInkBox(x, y, size, ink);
        if (!fitsWithin(box, view.width, view.height)) continue;
        const score = whiteFraction(box);
        if (score < minClean) continue;
        if (!pickBest) return { x, y };
        if (!best || score > best.score) best = { x, y, score };
      }
    }
    return best ? { x: best.x, y: best.y } : undefined;
  };

  const yFloor = Math.max(inset, paperBottomY + 6 * s);
  return (
    tryZone(Math.max(yFloor, paperBottomY + paperH * 0.15), paperBottomY + paperH * 0.34, 0.94) ??
    tryZone(Math.max(yFloor, paperBottomY + paperH * 0.16), paperBottomY + paperH * 0.31, 0.76, true) ??
    tryZone(yFloor, paperBottomY + paperH * 0.15, 0.95)
  );
}

function placeBelowContent(
  words: TextWord[],
  graphics: PageGraphics,
  view: { width: number; height: number },
  size: { width: number; height: number },
  ink: HrStamp["ink"],
  inset: number,
  s: number,
): { x: number; y: number } | undefined {
  const isFullPageBackground = (b: Box) =>
    b.right - b.x >= view.width * 0.85 && b.upper - b.y >= view.height * 0.85;
  // Ignore full-page frames/backgrounds when text exists, but keep full-page scans when text is absent.
  const imageBoxes = graphics.images.map(img => img.box);
  const activeGraphics = [
    ...(words.length ? imageBoxes.filter(b => !isFullPageBackground(b)) : imageBoxes),
    ...graphics.paths.filter(b => !isFullPageBackground(b)),
  ].filter(b => b.upper > 0 && b.y < view.height && b.right > 0 && b.x < view.width);

  const items: Box[] = [...words, ...activeGraphics];
  if (!items.length) return undefined;

  const inkW = (ink.right - ink.left) * size.width;
  const inkH = (ink.top - ink.bottom) * size.height;
  const footerBandTop = view.height * 0.1;
  const bodyItems = items.filter(b => b.upper >= footerBandTop);
  const marginItems = items.filter(b => b.upper < footerBandTop);

  let bodyBottom = Math.min(...items.map(b => b.y));
  let floorY = inset;
  if (bodyItems.length && marginItems.length) {
    const candidateBodyBottom = Math.min(...bodyItems.map(b => b.y));
    const marginTop = Math.max(...marginItems.map(b => b.upper));
    if (candidateBodyBottom - marginTop >= inkH + 24 * s) {
      bodyBottom = candidateBodyBottom;
      floorY = marginTop + 8 * s;
    }
  } else if (bodyItems.length) {
    bodyBottom = Math.min(...bodyItems.map(b => b.y));
  }

  const available = bodyBottom - floorY;
  if (available < inkH + 8 * s) return undefined;

  const gap = Math.min(20 * s, Math.max(8 * s, (available - inkH) * 0.25));
  const y = bodyBottom - gap - inkH - ink.bottom * size.height;
  const sideMargin = Math.max(inset, 40 * s);
  const xCandidates = [
    view.width - sideMargin - inkW - ink.left * size.width,
    sideMargin - ink.left * size.width,
    (view.width - inkW) / 2 - ink.left * size.width,
  ];
  const nonDecorWords = words.filter(w => !isDecoration(w.text));
  for (const x of xCandidates) {
    const box = stampInkBox(x, y, size, ink);
    if (
      fitsWithin(box, view.width, view.height) &&
      !nonDecorWords.some(w => boxesOverlap(box, w)) &&
      !activeGraphics.some(g => boxesOverlap(box, g))
    ) {
      return { x, y };
    }
  }
  return undefined;
}

async function findHrSignatureSpace(
  source: Buffer,
  size: { width: number; height: number },
  ink: HrStamp["ink"],
  inset: number,
): Promise<{ x: number; y: number } | undefined> {
  try {
    const task = getDocument({ data: new Uint8Array(source), useSystemFonts: false });
    try {
      const document = await task.promise;
      const last = await document.getPage(document.numPages);
      const view = last.getViewport({ scale: 1 / last.userUnit });
      const s = Math.max(0.4, view.width / 595);
      const { items } = await last.getTextContent();
      const words: TextWord[] = items.flatMap(item => {
        if (!("str" in item) || !item.str.trim()) return [];
        const [, , , , x, top] = Util.transform(view.transform, item.transform);
        const y = view.height - top;
        return [{ text: item.str.trim(), x, y, right: x + item.width, upper: y + item.height }];
      });
      const nonDecorWords = words.filter(w => !isDecoration(w.text));
      const tightLines = groupLines(words, 4 * s, 16 * s);
      const lines = groupLines(words, 4 * s, 45 * s);
      const inkW = (ink.right - ink.left) * size.width;
      const inkH = (ink.top - ink.bottom) * size.height;

      const overlapsWords = (box: Box, exclude: TextWord[]) => {
        const excluded = new Set(exclude);
        return nonDecorWords.some(w => !excluded.has(w) && boxesOverlap(box, w));
      };

      // 1. Match "HR MANAGER" paired with "SIGNATURE" (words first, then tight line segments for split PDF text).
      const findPairedSignature = (candidates: (TextWord | TextLine)[], excludeWords: (c: TextWord | TextLine) => TextWord[]) => {
        for (const manager of candidates.filter(c => /^(?:HR|HUMAN RESOURCES)\s+MANAGER\s*:?$/i.test(c.text))) {
          const above = candidates.find(c => /^SIGNATURE\s*:?$/i.test(c.text)
            && Math.abs(c.x - manager.x) < 30 * s && c.y >= manager.y && c.y - manager.y < 65 * s);
          if (above) {
            const x = (above.x + above.right - (ink.left + ink.right) * size.width) / 2;
            // The uppercase glyphs occupy the cap height above the PDF text baseline.
            const capTop = above.y + 0.67 * (above.upper - above.y);
            const y = capTop - ink.bottom * size.height;
            const box = stampInkBox(x, y, size, ink);
            if (fitsWithin(box, view.width, view.height) && !overlapsWords(box, excludeWords(above))) {
              return { x, y };
            }
          }
          const below = candidates.find(c => /^SIGNATURE\s*:?$/i.test(c.text)
            && Math.abs(c.x - manager.x) < 40 * s && manager.y > c.upper && manager.y - c.upper < 65 * s);
          if (below) {
            const x = (manager.x + manager.right - (ink.left + ink.right) * size.width) / 2;
            const gapBetween = manager.y - below.upper;
            const y = (gapBetween >= inkH + 4 * s
              ? below.upper + (gapBetween - inkH) / 2
              : manager.upper + 4 * s) - ink.bottom * size.height;
            const box = stampInkBox(x, y, size, ink);
            if (fitsWithin(box, view.width, view.height) && !overlapsWords(box, excludeWords(manager))) {
              return { x, y };
            }
          }
        }
        return undefined;
      };

      const paired =
        findPairedSignature(words, c => [c as TextWord]) ??
        findPairedSignature(tightLines, c => (c as TextLine).words);
      if (paired) return paired;

      // 2. Match the inline "HR Manager:" signature line (with "For ... Adyapan" above or "Date:" below).
      for (const line of [...tightLines, ...lines]) {
        if (!/^(?:HR|HUMAN\s+RESOURCES)\s+MANAGER\b/i.test(line.text)) continue;
        const hrStart = line.words[0];
        const colonWord = line.words.find(w => w.text.includes(":")) ?? line.words[line.words.length - 1];
        const hasCompanyAbove = tightLines.some(other =>
          other !== line && other.y > hrStart.y && other.y - hrStart.y < 55 * s
          && Math.abs(other.x - hrStart.x) < 40 * s && /\b(?:FOR|ADYAPAN)\b/i.test(other.text));
        const dateLine = tightLines.find(other =>
          other !== line && hrStart.y > other.y && hrStart.y - other.y < 55 * s
          && Math.abs(other.x - hrStart.x) < 40 * s && /\bDATE\s*:?/i.test(other.text));
        if (!hasCompanyAbove && !dateLine) continue;

        const labelRight = /:\s*$/.test(colonWord.text)
          ? colonWord.right
          : hrStart.x + Math.min(colonWord.right - hrStart.x, 72 * s);
        const desiredLeft = Math.min(labelRight + 6 * s, view.width - Math.max(inset, 12 * s) - inkW);
        const x = Math.max(hrStart.x, desiredLeft) - ink.left * size.width;
        // Sit slightly above Date: / centered on the HR Manager line rather than dropping onto Date:.
        const targetBottom = dateLine ? Math.max(dateLine.upper + 3 * s, hrStart.y - 2 * s) : hrStart.y - 4 * s;
        const y = targetBottom - ink.bottom * size.height;
        const box = stampInkBox(x, y, size, ink);
        if (fitsWithin(box, view.width, view.height)) {
          return { x, y };
        }
      }

      // 3. Match "Authorised/Authorized Signatory" block if present.
      for (const line of tightLines) {
        if (!/^(?:AUTHORI[SZ]ED\s+SIGNATORY|FOR\s+(?:SR'?S\s+)?ADYAPAN\b.*)$/i.test(line.text)) continue;
        const x = (line.x + line.right - (ink.left + ink.right) * size.width) / 2;
        const y = (line.upper + 4 * s) - ink.bottom * size.height;
        const box = stampInkBox(x, y, size, ink);
        if (fitsWithin(box, view.width, view.height) && !overlapsWords(box, line.words)) {
          return { x, y };
        }
      }

      // 4. Match closing block ("With Regards" + "Adyapan", ignoring any manager name in between).
      const regards = lines.find(l => /^(?:WITH\s+)?REGARDS\s*:?$/i.test(l.text));
      const company = regards && lines.find(l =>
        l !== regards && /^ADYAPAN\b/i.test(l.text)
        && Math.abs(l.x - regards.x) < 35 * s && regards.y > l.y && regards.y - l.y < 95 * s);
      if (regards && company) {
        const x = (view.width - 56 * s - inkW) - ink.left * size.width;
        const blockMidY = (regards.upper + company.y) / 2;
        const y = (blockMidY - inkH / 2) - ink.bottom * size.height;
        const box = stampInkBox(x, y, size, ink);
        if (fitsWithin(box, view.width, view.height) && !overlapsWords(box, [])) {
          return { x, y };
        }
      }

      // 5. On scanned image-only pages or partially filled pages, place inside clean whitespace on the page.
      const graphics = await extractGraphicBoxes(last, view);
      if (!words.length) {
        const scanned = await placeOnScannedPage(last, graphics, view, size, ink, inset, s);
        if (scanned) return scanned;
      }
      return placeBelowContent(words, graphics, view, size, ink, inset, s);
    } finally {
      await task.destroy().catch(() => {});
    }
  } catch (e) {
    console.error("HR signature block lookup failed:", e instanceof Error ? e.name : "unknown error");
    throw new Problem("The signing service could not read the signature area. The offer is still awaiting issuance.", 503);
  }
}
// Fingerprint of the retired, unfilled demo PDF. An uploaded filename is not evidence of its contents.
export function requireSignedOffer(bytes: Uint8Array) {
  requireThat(
    createHash("sha256").update(bytes).digest("hex") !== "cef8022e05d3571f4014c0f945a374a0b5ad81248d16e68935f7ff6c33775ef6",
    "The blank sample offer cannot be issued. Upload the intern's signed offer letter.",
  );
}

export async function countersign(source: Buffer, inv: Invitation) {
  requireSignedOffer(source);
  if (process.env.SIGNING_URL) {
    const url = new URL(process.env.SIGNING_URL);
    requireThat(
      url.protocol === "https:" && process.env.SIGNING_TOKEN,
      "Configure the authorized signing service.",
      503,
    );
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + process.env.SIGNING_TOKEN!,
        "Content-Type": "application/pdf",
        "Idempotency-Key":
          inv.id + ":" + inv.files.find((f) => f.slot === "signed")!.id,
        "X-Offer-Reference": inv.reference!,
      },
      body: new Uint8Array(source),
      signal: AbortSignal.timeout(40000),
    });
    requireThat(
      response.ok,
      "The signing service could not issue the letter. Retry this submission.",
      502,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const pdf = await PDFDocument.load(bytes);
    requireThat(
      pdf.getPageCount() > 0,
      "Signing service returned an empty PDF.",
      502,
    );
    return bytes;
  }
  const pdf = await PDFDocument.load(source);
  const { bytes, ink } = await loadHrStamp();
  const stamp = await pdf.embedPng(bytes);

  const page = pdf.getPages().at(-1);
  requireThat(page, "The submitted offer has no pages.");
  const crop = page.getCropBox();
  const media = page.getMediaBox();
  const angle = (page.getRotation().angle % 360 + 360) % 360;
  const horizontal = angle === 0 || angle === 180;
  const width = horizontal ? crop.width : crop.height;
  const height = horizontal ? crop.height : crop.width;
  const inset = Math.min(Math.max(8, width * 0.02), width / 10);
  const size = stamp.scaleToFit(
    Math.min(width * 0.29, width - 2 * inset),
    Math.min(height * 0.14, width * 0.145),
  );
  const footer = size.height + 2 * inset;

  const cos = Math.round(Math.cos(angle * Math.PI / 180));
  const sin = Math.round(Math.sin(angle * Math.PI / 180));
  const left = crop.x + (angle === 90 || angle === 180 ? crop.width : 0);
  const bottom = crop.y + (angle === 180 || angle === 270 ? crop.height : 0);
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(cos, sin, -sin, cos, left, bottom));
  const signature = await findHrSignatureSpace(source, size, ink, inset);
  if (signature) {
    page.drawImage(stamp, { ...signature, ...size, blendMode: BlendMode.Multiply });
    page.pushOperators(popGraphicsState());
    return pdf.save();
  }

  // Layouts without a clear HR signature block retain the separate footer.
  const x = crop.x - (angle === 270 ? footer : 0);
  const y = crop.y - (angle === 0 ? footer : 0);
  const w = crop.width + (horizontal ? 0 : footer);
  const h = crop.height + (horizontal ? footer : 0);
  const mx = Math.min(media.x, x), my = Math.min(media.y, y);
  page.setMediaBox(mx, my, Math.max(media.x + media.width, x + w) - mx,
    Math.max(media.y + media.height, y + h) - my);
  page.setCropBox(x, y, w, h);

  page.drawRectangle({ x: 0, y: -footer, width, height: footer, color: rgb(1, 1, 1) });
  page.drawImage(stamp, { x: width - inset - size.width, y: -footer + inset, ...size });
  page.pushOperators(popGraphicsState());
  return pdf.save();
}
