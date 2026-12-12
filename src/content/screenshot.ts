import type { ExtensionMessage, ScreenshotFormat } from '../types';

export interface ScreenshotOptions {
  format: ScreenshotFormat;
  maxHeight: number;
  quality: number;
}

export interface CapturedScreenshot {
  dataUrl: string;
  width: number;
  height: number;
  format: ScreenshotFormat;
  method: 'canvas' | 'tab-crop';
}

export interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CropBox {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

function formatToMime(format: ScreenshotFormat): string {
  if (format === 'png') return 'image/png';
  if (format === 'jpeg') return 'image/jpeg';
  return 'image/webp';
}

function computeScaledDimensions(srcW: number, srcH: number, maxHeight: number): { width: number; height: number } {
  if (srcW <= 0 || srcH <= 0) return { width: 640, height: 360 };
  if (maxHeight <= 0 || srcH <= maxHeight) {
    return { width: Math.round(srcW), height: Math.round(srcH) };
  }
  const scale = maxHeight / srcH;
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale)),
  };
}

/**
 * Computes the actual rendered video picture rect inside a `<video>` element's CSS layout box,
 * stripping letterbox / pillarbox bars when `object-fit` is `contain` (the default for `<video>`).
 */
export function computeRenderedVideoRect(
  box: RectBox,
  videoWidth: number,
  videoHeight: number,
  objectFit = 'contain'
): RectBox {
  if (
    box.width <= 0 ||
    box.height <= 0 ||
    videoWidth <= 0 ||
    videoHeight <= 0 ||
    (objectFit !== 'contain' && objectFit !== 'scale-down' && objectFit !== '')
  ) {
    return box;
  }

  const videoAspect = videoWidth / videoHeight;
  const boxAspect = box.width / box.height;
  if (!Number.isFinite(videoAspect) || !Number.isFinite(boxAspect) || Math.abs(boxAspect - videoAspect) <= 0.01) {
    return box;
  }

  if (boxAspect > videoAspect) {
    // Pillarboxed (bars left & right)
    const renderW = box.height * videoAspect;
    return {
      left: box.left + (box.width - renderW) / 2,
      top: box.top,
      width: renderW,
      height: box.height,
    };
  }

  // Letterboxed (bars top & bottom)
  const renderH = box.width / videoAspect;
  return {
    left: box.left,
    top: box.top + (box.height - renderH) / 2,
    width: box.width,
    height: renderH,
  };
}

/**
 * Converts a CSS-pixel video rect into an exact pixel crop inside a `captureVisibleTab` image,
 * clipping to the visible viewport and accounting for DPR / browser zoom / scrollbar width.
 * Returns `null` if the video is not visibly on screen.
 */
export function computeVideoCropBox(
  renderedVideoRect: RectBox,
  viewport: { innerWidth: number; innerHeight: number; clientWidth: number; clientHeight: number; dpr: number },
  imageSize: { width: number; height: number }
): CropBox | null {
  if (imageSize.width <= 0 || imageSize.height <= 0) return null;

  const dpr = viewport.dpr > 0 ? viewport.dpr : 1;
  const cw = viewport.clientWidth > 0 ? viewport.clientWidth : viewport.innerWidth;
  const ch = viewport.clientHeight > 0 ? viewport.clientHeight : viewport.innerHeight;

  // Pick whichever viewport dimension matches captureVisibleTab's captured area (handles classic vs overlay scrollbars)
  const refW =
    Math.abs(imageSize.width - cw * dpr) <= Math.abs(imageSize.width - viewport.innerWidth * dpr)
      ? cw
      : viewport.innerWidth;
  const refH =
    Math.abs(imageSize.height - ch * dpr) <= Math.abs(imageSize.height - viewport.innerHeight * dpr)
      ? ch
      : viewport.innerHeight;

  if (refW <= 0 || refH <= 0) return null;

  const visLeft = Math.max(0, Math.min(refW, renderedVideoRect.left));
  const visTop = Math.max(0, Math.min(refH, renderedVideoRect.top));
  const visRight = Math.max(visLeft, Math.min(refW, renderedVideoRect.left + renderedVideoRect.width));
  const visBottom = Math.max(visTop, Math.min(refH, renderedVideoRect.top + renderedVideoRect.height));
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;

  if (visW <= 40 || visH <= 40) return null;

  const scaleX = imageSize.width / refW;
  const scaleY = imageSize.height / refH;

  const sx = Math.max(0, Math.min(imageSize.width - 1, Math.round(visLeft * scaleX)));
  const sy = Math.max(0, Math.min(imageSize.height - 1, Math.round(visTop * scaleY)));
  const sw = Math.max(0, Math.min(imageSize.width - sx, Math.round(visW * scaleX)));
  const sh = Math.max(0, Math.min(imageSize.height - sy, Math.round(visH * scaleY)));

  if (sw <= 40 || sh <= 40) return null;
  return { sx, sy, sw, sh };
}

/**
 * Checks whether a canvas frame is completely black/transparent (typical of DRM-protected video).
 * Samples a 5x5 interior grid so dark night scenes on non-DRM sites don't false-positive.
 */
function isBlankOrBlackCanvas(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  try {
    const steps = [0.15, 0.32, 0.5, 0.68, 0.85];
    for (const ny of steps) {
      const y = Math.min(height - 1, Math.max(0, Math.floor(height * ny)));
      for (const nx of steps) {
        const x = Math.min(width - 1, Math.max(0, Math.floor(width * nx)));
        const [r, g, b, a] = ctx.getImageData(x, y, 1, 1).data;
        if (a > 0 && (r > 3 || g > 3 || b > 3)) {
          return false;
        }
      }
    }
    return true;
  } catch {
    // Tainted canvas (CORS/DRM)
    return true;
  }
}

function waitForCleanPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        // Allow Chrome's GPU compositor to commit the overlay-free frame before captureVisibleTab
        window.setTimeout(resolve, 45);
      });
    });
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode tab screenshot'));
    img.src = src;
  });
}

const SKIP_HIDE_TAGS = new Set(['HEAD', 'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE']);

type StylableElement = Element & ElementCSSInlineStyle;

interface SavedElementStyle {
  el: StylableElement;
  opacity: [string, string];
  visibility: [string, string];
  transition: [string, string];
  animation: [string, string];
}

function isStylableElement(node: Element): node is StylableElement {
  return 'style' in node && node.style != null;
}

/**
 * Temporarily hides EVERY element in the DOM that is not the `<video>` itself or one of its
 * ancestors (e.g. Amazon Prime Video player controls, X-Ray, title bar, pause scrim, seekbar,
 * Netflix/YouTube chrome, native subtitles, and any other overlays).
 *
 * Uses `opacity: 0 !important; visibility: hidden !important; transition: none !important;` so:
 * - Zero layout reflow occurs (video dimensions & position remain bit-for-bit unchanged)
 * - No descendant can override `opacity: 0` with `visibility: visible`
 * - CSS fade transitions can't leave half-visible menus in the snapshot
 *
 * Returns a cleanup callback that restores every element's exact original inline styles.
 */
export function temporarilyHideNonVideoOverlays(video: HTMLVideoElement): () => void {
  const saved: SavedElementStyle[] = [];
  const seen = new Set<Element>();

  const hideEl = (el: StylableElement) => {
    if (seen.has(el) || SKIP_HIDE_TAGS.has(el.tagName.toUpperCase())) return;
    // OverlayManager hides/restores its own host via display:none; skip to avoid style restore clobbering
    if (el.id === 'kotostream-overlay-host') return;
    seen.add(el);
    saved.push({
      el,
      opacity: [el.style.getPropertyValue('opacity'), el.style.getPropertyPriority('opacity')],
      visibility: [el.style.getPropertyValue('visibility'), el.style.getPropertyPriority('visibility')],
      transition: [el.style.getPropertyValue('transition'), el.style.getPropertyPriority('transition')],
      animation: [el.style.getPropertyValue('animation'), el.style.getPropertyPriority('animation')],
    });
    el.style.setProperty('transition', 'none', 'important');
    el.style.setProperty('animation', 'none', 'important');
    el.style.setProperty('opacity', '0', 'important');
    el.style.setProperty('visibility', 'hidden', 'important');
  };

  let cur: Element | null = video;
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  while (cur && cur !== docEl) {
    const parent: Element | null = cur.parentElement;
    if (parent) {
      for (const child of Array.from(parent.children)) {
        if (child !== cur && isStylableElement(child)) {
          hideEl(child);
        }
      }
      cur = parent;
    } else {
      const root: Node | null = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
        for (const child of Array.from(root.children)) {
          if (child !== cur && isStylableElement(child)) {
            hideEl(child);
          }
        }
        cur = root.host ?? null;
      } else {
        break;
      }
    }
  }

  // Temporarily hide native HTML5 video controls & built-in <track> captions if active
  const hadControls = video.controls;
  if (hadControls) {
    try {
      video.controls = false;
    } catch {
      // ignore
    }
  }

  const hiddenTracks: TextTrack[] = [];
  if (video.textTracks) {
    for (let i = 0; i < video.textTracks.length; i++) {
      const track = video.textTracks[i];
      if (track && track.mode === 'showing') {
        try {
          track.mode = 'hidden';
          hiddenTracks.push(track);
        } catch {
          // ignore
        }
      }
    }
  }

  return () => {
    for (const entry of saved) {
      const { el, opacity, visibility, transition, animation } = entry;
      if (opacity[0]) el.style.setProperty('opacity', opacity[0], opacity[1]);
      else el.style.removeProperty('opacity');

      if (visibility[0]) el.style.setProperty('visibility', visibility[0], visibility[1]);
      else el.style.removeProperty('visibility');

      if (transition[0]) el.style.setProperty('transition', transition[0], transition[1]);
      else el.style.removeProperty('transition');

      if (animation[0]) el.style.setProperty('animation', animation[0], animation[1]);
      else el.style.removeProperty('animation');
    }

    if (hadControls) {
      try {
        video.controls = true;
      } catch {
        // ignore
      }
    }

    for (const track of hiddenTracks) {
      try {
        track.mode = 'showing';
      } catch {
        // ignore
      }
    }
  };
}

/**
 * Captures a clean Migaku-style video-only screenshot:
 * 1. Tries direct HTML5 <video> canvas draw (instant, zero UI, exact video resolution).
 * 2. If DRM (Amazon Prime / Netflix) produces a black/tainted canvas, temporarily hides BOTH
 *    the KotoStream overlay AND all page/player overlays sitting over the <video>, waits for
 *    Chrome's compositor to present the clean frame, captures via chrome.tabs.captureVisibleTab,
 *    crops strictly to the rendered video picture rect (stripping letterbox bars & page chrome),
 *    and scales/encodes to WebP/JPEG/PNG.
 */
export async function captureCleanVideoScreenshot(
  video: HTMLVideoElement | null,
  options: ScreenshotOptions,
  hideOverlay: () => void,
  showOverlay: () => void
): Promise<CapturedScreenshot | null> {
  if (!video || !video.isConnected) return null;

  const mime = formatToMime(options.format);
  const quality = Math.min(1, Math.max(0.1, options.quality));

  // Step 1: Direct <video> canvas capture (non-DRM sites like YouTube / local videos)
  if (video.videoWidth > 0 && video.videoHeight > 0) {
    try {
      const { width, height } = computeScaledDimensions(
        video.videoWidth,
        video.videoHeight,
        options.maxHeight
      );
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(video, 0, 0, width, height);
        if (!isBlankOrBlackCanvas(ctx, width, height)) {
          const dataUrl = canvas.toDataURL(mime, quality);
          return { dataUrl, width, height, format: options.format, method: 'canvas' };
        }
      }
    } catch {
      // Fall through to DRM-safe tab capture + video crop
    }
  }

  // Verify the video is actually visible on screen before hiding UI / capturing the tab
  const rawRect = video.getBoundingClientRect();
  if (rawRect.width <= 40 || rawRect.height <= 40) {
    return null;
  }

  const objectFit = typeof getComputedStyle === 'function' ? getComputedStyle(video).objectFit : 'contain';
  const renderedRect = computeRenderedVideoRect(
    { left: rawRect.left, top: rawRect.top, width: rawRect.width, height: rawRect.height },
    video.videoWidth,
    video.videoHeight,
    objectFit
  );

  // Step 2: DRM-safe visible tab capture with BOTH KotoStream UI and site player overlays hidden
  let rawTabDataUrl: string | undefined;
  let restorePageOverlays: (() => void) | null = null;

  hideOverlay();
  try {
    restorePageOverlays = temporarilyHideNonVideoOverlays(video);
    // Force synchronous style/layout commit so the hidden state takes effect immediately
    void document.documentElement.offsetHeight;
    await waitForCleanPaint();

    const res = (await chrome.runtime.sendMessage({
      type: 'CAPTURE_SCREENSHOT',
    } satisfies ExtensionMessage)) as { dataUrl?: string; error?: string };
    rawTabDataUrl = res?.dataUrl;
  } finally {
    restorePageOverlays?.();
    showOverlay();
  }

  if (!rawTabDataUrl) return null;

  try {
    const img = await loadImage(rawTabDataUrl);
    const crop = computeVideoCropBox(
      renderedRect,
      {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        clientWidth: document.documentElement.clientWidth,
        clientHeight: document.documentElement.clientHeight,
        dpr: window.devicePixelRatio || 1,
      },
      { width: img.naturalWidth, height: img.naturalHeight }
    );

    // Never fall back to returning an uncropped full-tab screenshot containing site menus
    if (!crop) return null;

    const { width, height } = computeScaledDimensions(crop.sw, crop.sh, options.maxHeight);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, width, height);
    const dataUrl = canvas.toDataURL(mime, quality);
    return { dataUrl, width, height, format: options.format, method: 'tab-crop' };
  } catch {
    return null;
  }
}
