import { describe, expect, it, vi } from 'vitest';
import {
  captureCleanVideoScreenshot,
  computeRenderedVideoRect,
  computeVideoCropBox,
  temporarilyHideNonVideoOverlays,
} from '../src/content/screenshot';

class FakeStyle {
  private props = new Map<string, { value: string; priority: string }>();

  setProperty(name: string, value: string, priority = '') {
    this.props.set(name, { value, priority });
  }
  getPropertyValue(name: string): string {
    return this.props.get(name)?.value ?? '';
  }
  getPropertyPriority(name: string): string {
    return this.props.get(name)?.priority ?? '';
  }
  removeProperty(name: string) {
    this.props.delete(name);
  }
}

class FakeEl {
  public tagName: string;
  public id: string;
  public style = new FakeStyle();
  public parentElement: FakeEl | null = null;
  public children: FakeEl[] = [];
  public controls = false;
  public textTracks: Array<{ mode: string }> = [];

  constructor(tagName: string, id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  append(...kids: FakeEl[]) {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
  }

  getRootNode() {
    return null;
  }
}

describe('clean video screenshot cropping', () => {
  it('strips pillarbox black bars on ultrawide viewports (object-fit: contain)', () => {
    const rect = computeRenderedVideoRect(
      { left: 0, top: 0, width: 2560, height: 1080 },
      1920,
      1080,
      'contain'
    );
    expect(rect.left).toBeCloseTo(320, 1);
    expect(rect.top).toBe(0);
    expect(rect.width).toBeCloseTo(1920, 1);
    expect(rect.height).toBe(1080);
  });

  it('strips letterbox black bars on tall viewports (object-fit: contain)', () => {
    const rect = computeRenderedVideoRect(
      { left: 0, top: 0, width: 1440, height: 1080 },
      1920,
      1080,
      'contain'
    );
    expect(rect.left).toBe(0);
    expect(rect.top).toBeCloseTo(135, 1);
    expect(rect.width).toBe(1440);
    expect(rect.height).toBeCloseTo(810, 1);
  });

  it('keeps full element box when object-fit is cover', () => {
    const rect = computeRenderedVideoRect(
      { left: 100, top: 80, width: 1200, height: 900 },
      1920,
      1080,
      'cover'
    );
    expect(rect).toEqual({ left: 100, top: 80, width: 1200, height: 900 });
  });

  it('crops strictly to the video area excluding surrounding Amazon page menus and scrollbar', () => {
    // 1440px viewport with 15px vertical scrollbar (clientWidth=1425), 2x HiDPI => tab image is 2850x1800
    const crop = computeVideoCropBox(
      { left: 120, top: 90, width: 960, height: 540 },
      { innerWidth: 1440, innerHeight: 900, clientWidth: 1425, clientHeight: 900, dpr: 2 },
      { width: 2850, height: 1800 }
    );
    expect(crop).toEqual({ sx: 240, sy: 180, sw: 1920, sh: 1080 });
  });

  it('clips properly when video is partially scrolled off-screen instead of overflowing into menus below', () => {
    const crop = computeVideoCropBox(
      { left: 0, top: -100, width: 1280, height: 720 },
      { innerWidth: 1440, innerHeight: 900, clientWidth: 1440, clientHeight: 900, dpr: 1 },
      { width: 1440, height: 900 }
    );
    expect(crop).toEqual({ sx: 0, sy: 0, sw: 1280, sh: 620 });
  });

  it('returns null instead of full-tab capture when video is off-screen or collapsed', () => {
    const offscreen = computeVideoCropBox(
      { left: 0, top: -800, width: 1280, height: 720 },
      { innerWidth: 1440, innerHeight: 900, clientWidth: 1440, clientHeight: 900, dpr: 1 },
      { width: 1440, height: 900 }
    );
    expect(offscreen).toBeNull();
  });

  it('hides all non-video sibling overlays (Amazon player controls, header, X-Ray) and restores exact styles', () => {
    const html = new FakeEl('html');
    const head = new FakeEl('head');
    const body = new FakeEl('body');
    const amazonNavbar = new FakeEl('header');
    const player = new FakeEl('div', 'dv-web-player');
    const renderer = new FakeEl('div');
    const video = new FakeEl('video');
    video.controls = true;
    video.textTracks = [{ mode: 'showing' }];
    const primeOverlays = new FakeEl('div');
    primeOverlays.style.setProperty('opacity', '0.9');
    const kotoHost = new FakeEl('div', 'kotostream-overlay-host');

    renderer.append(video);
    player.append(renderer, primeOverlays);
    body.append(amazonNavbar, player, kotoHost);
    html.append(head, body);

    const restore = temporarilyHideNonVideoOverlays(video as unknown as HTMLVideoElement);

    // Ancestors & video itself must remain untouched
    expect(video.style.getPropertyValue('opacity')).toBe('');
    expect(renderer.style.getPropertyValue('opacity')).toBe('');
    expect(player.style.getPropertyValue('opacity')).toBe('');
    expect(body.style.getPropertyValue('opacity')).toBe('');

    // Amazon controls + page navbar must be hidden instantly
    expect(primeOverlays.style.getPropertyValue('opacity')).toBe('0');
    expect(primeOverlays.style.getPropertyPriority('opacity')).toBe('important');
    expect(primeOverlays.style.getPropertyValue('visibility')).toBe('hidden');
    expect(primeOverlays.style.getPropertyValue('transition')).toBe('none');
    expect(amazonNavbar.style.getPropertyValue('opacity')).toBe('0');
    expect(head.style.getPropertyValue('opacity')).toBe('');
    // KotoStream host is managed by OverlayManager's hideOverlay callback (not clobbered here)
    expect(kotoHost.style.getPropertyValue('opacity')).toBe('');
    // Native controls & showing text tracks hidden
    expect(video.controls).toBe(false);
    expect(video.textTracks[0].mode).toBe('hidden');

    restore();

    // Everything restored to exact original state
    expect(primeOverlays.style.getPropertyValue('opacity')).toBe('0.9');
    expect(primeOverlays.style.getPropertyPriority('opacity')).toBe('');
    expect(primeOverlays.style.getPropertyValue('visibility')).toBe('');
    expect(primeOverlays.style.getPropertyValue('transition')).toBe('');
    expect(amazonNavbar.style.getPropertyValue('opacity')).toBe('');
    expect(video.controls).toBe(true);
    expect(video.textTracks[0].mode).toBe('showing');
  });

  it('creates the direct video readback canvas with willReadFrequently enabled', async () => {
    const getContext = vi.fn().mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn().mockReturnValue({ data: new Uint8ClampedArray([120, 80, 40, 255]) }),
    });
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext,
      toDataURL: vi.fn().mockReturnValue('data:image/webp;base64,abc'),
    };
    const origDocument = globalThis.document;
    vi.stubGlobal('document', {
      createElement: vi.fn().mockReturnValue(fakeCanvas),
    });

    try {
      const video = {
        isConnected: true,
        videoWidth: 1280,
        videoHeight: 720,
      } as unknown as HTMLVideoElement;

      const shot = await captureCleanVideoScreenshot(
        video,
        { format: 'webp', maxHeight: 360, quality: 0.85 },
        () => {},
        () => {}
      );

      expect(getContext).toHaveBeenCalledWith('2d', { willReadFrequently: true });
      expect(shot).toEqual({
        dataUrl: 'data:image/webp;base64,abc',
        width: 640,
        height: 360,
        format: 'webp',
        method: 'canvas',
      });
    } finally {
      vi.stubGlobal('document', origDocument);
    }
  });
});
