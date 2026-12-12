import type { RectBox } from '../content/screenshot';
import type { PixelRubyRegion } from '../types';

export type { RectBox } from '../content/screenshot';

export interface ProjectedRubyBox {
  region: PixelRubyRegion;
  left: number;
  top: number;
  width: number;
  height: number;
  fontSizePx: number;
  isVertical: boolean;
}

const MIN_CLICKABLE_PX = 18;
const DUPLICATE_IOU_THRESHOLD = 0.72;
const VERTICAL_ASPECT_RATIO = 1.65;
const MIN_FONT_SIZE_PX = 11;
const MAX_FONT_SIZE_PX = 32;
const FONT_SIZE_SCALE = 0.72;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Computes Intersection-over-Union (IoU) in `[0, 1]` between two axis-aligned rectangles.
 */
export function computeBoxIoU(a: RectBox, b: RectBox): number {
  if (
    !Number.isFinite(a.left) ||
    !Number.isFinite(a.top) ||
    !Number.isFinite(a.width) ||
    !Number.isFinite(a.height) ||
    !Number.isFinite(b.left) ||
    !Number.isFinite(b.top) ||
    !Number.isFinite(b.width) ||
    !Number.isFinite(b.height) ||
    a.width <= 0 ||
    a.height <= 0 ||
    b.width <= 0 ||
    b.height <= 0
  ) {
    return 0;
  }

  const interLeft = Math.max(a.left, b.left);
  const interTop = Math.max(a.top, b.top);
  const interRight = Math.min(a.left + a.width, b.left + b.width);
  const interBottom = Math.min(a.top + a.height, b.top + b.height);

  const interW = Math.max(0, interRight - interLeft);
  const interH = Math.max(0, interBottom - interTop);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;

  const unionArea = a.width * a.height + b.width * b.height - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

/**
 * Projects a Gemini-normalized bounding box `[ymin, xmin, ymax, xmax]` in `0..1000`
 * back into CSS pixels inside `targetRect`, clamping inside `targetRect` and
 * enforcing a minimum clickable footprint (`>= 18px` when `targetRect` allows).
 */
export function projectNormalizedBoxToRect(
  bbox: [number, number, number, number],
  targetRect: RectBox
): RectBox {
  if (
    !Number.isFinite(targetRect.left) ||
    !Number.isFinite(targetRect.top) ||
    !Number.isFinite(targetRect.width) ||
    !Number.isFinite(targetRect.height) ||
    targetRect.width <= 0 ||
    targetRect.height <= 0
  ) {
    return {
      left: Number.isFinite(targetRect.left) ? targetRect.left : 0,
      top: Number.isFinite(targetRect.top) ? targetRect.top : 0,
      width: 0,
      height: 0,
    };
  }

  const rawYmin = clamp(bbox[0], 0, 1000);
  const rawXmin = clamp(bbox[1], 0, 1000);
  const rawYmax = clamp(bbox[2], 0, 1000);
  const rawXmax = clamp(bbox[3], 0, 1000);

  const ymin = Math.min(rawYmin, rawYmax);
  const ymax = Math.max(rawYmin, rawYmax);
  const xmin = Math.min(rawXmin, rawXmax);
  const xmax = Math.max(rawXmin, rawXmax);

  const rawLeft = targetRect.left + (xmin / 1000) * targetRect.width;
  const rawTop = targetRect.top + (ymin / 1000) * targetRect.height;
  const rawWidth = ((xmax - xmin) / 1000) * targetRect.width;
  const rawHeight = ((ymax - ymin) / 1000) * targetRect.height;

  const minWidth = Math.min(MIN_CLICKABLE_PX, targetRect.width);
  const minHeight = Math.min(MIN_CLICKABLE_PX, targetRect.height);

  const width = clamp(rawWidth, minWidth, targetRect.width);
  const height = clamp(rawHeight, minHeight, targetRect.height);

  const unClampedLeft = rawWidth < width ? rawLeft - (width - rawWidth) / 2 : rawLeft;
  const unClampedTop = rawHeight < height ? rawTop - (height - rawHeight) / 2 : rawTop;

  const maxLeft = targetRect.left + targetRect.width - width;
  const maxTop = targetRect.top + targetRect.height - height;

  const left = clamp(unClampedLeft, targetRect.left, maxLeft);
  const top = clamp(unClampedTop, targetRect.top, maxTop);

  return { left, top, width, height };
}

function scoreCandidate(box: ProjectedRubyBox): number {
  const confidence =
    typeof box.region.confidence === 'number' && Number.isFinite(box.region.confidence)
      ? box.region.confidence
      : 0.5;
  return confidence * 1000 + box.region.text.trim().length;
}

/**
 * Projects Vision Scene OCR regions into overlay-container-relative CSS boxes
 * aligned strictly to `renderedVideoRect` (stripping letterbox/pillarbox bars),
 * deduplicating heavily overlapping detections (`IoU > 0.72`), inferring vertical
 * text orientation, and computing readable overlay font sizes clamped to `[11, 32]`.
 */
export function projectSceneOcrRegions(
  regions: PixelRubyRegion[],
  renderedVideoRect: RectBox,
  containerRect: RectBox
): ProjectedRubyBox[] {
  if (
    !Array.isArray(regions) ||
    regions.length === 0 ||
    renderedVideoRect.width <= 0 ||
    renderedVideoRect.height <= 0
  ) {
    return [];
  }

  const kept: ProjectedRubyBox[] = [];

  for (const region of regions) {
    if (!region || typeof region.text !== 'string' || !region.text.trim()) {
      continue;
    }
    if (!Array.isArray(region.bbox) || region.bbox.length < 4) {
      continue;
    }

    const projected = projectNormalizedBoxToRect(region.bbox, renderedVideoRect);
    if (projected.width <= 0 || projected.height <= 0) {
      continue;
    }

    const left = projected.left - containerRect.left;
    const top = projected.top - containerRect.top;
    const width = projected.width;
    const height = projected.height;

    const trimmedText = region.text.trim();
    const isVertical =
      region.vertical ?? (height > width * VERTICAL_ASPECT_RATIO && trimmedText.length >= 2);

    const primaryDimension = isVertical ? width : height;
    const fontSizePx = Math.round(
      clamp(primaryDimension * FONT_SIZE_SCALE, MIN_FONT_SIZE_PX, MAX_FONT_SIZE_PX)
    );

    const candidate: ProjectedRubyBox = {
      region,
      left,
      top,
      width,
      height,
      fontSizePx,
      isVertical,
    };

    let duplicateIdx = -1;
    for (let i = 0; i < kept.length; i++) {
      if (computeBoxIoU(candidate, kept[i]) > DUPLICATE_IOU_THRESHOLD) {
        duplicateIdx = i;
        break;
      }
    }

    if (duplicateIdx === -1) {
      kept.push(candidate);
    } else if (scoreCandidate(candidate) > scoreCandidate(kept[duplicateIdx])) {
      kept[duplicateIdx] = candidate;
    }
  }

  return kept;
}
