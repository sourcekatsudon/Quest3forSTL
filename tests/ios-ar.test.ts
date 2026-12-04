import { afterEach, describe, expect, it, vi } from 'vitest';
import QRCode from 'qrcode';
import {
  AnimationClip,
  Bone,
  BoxGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  Float32BufferAttribute,
} from '@iwsdk/core';
import {
  APP_URL,
  buildIosArModelURL,
  getShareURL,
  isSavedModelId,
  parseIosArLaunchURL,
} from '../src/app-url';
import { ModelLibrary } from '../src/library';
import { parseSTL, type ParsedModel } from '../src/model';
import type { ModelRecord } from '../shared/models';
import {
  MAX_USDZ_TRIANGLES,
  USDZ_MIME_TYPE,
  buildQuickLookHref,
  exportParsedModelToUsdz,
  prepareUsdzScene,
  sanitizeUsdzFilename,
} from '../src/usdz';
import {
  IOSQuickLookController,
  IosArDeepLinkSession,
  QUICKLOOK_IMAGE_SRC,
  copyTextToClipboard,
  detectQuickLookSupport,
  resolveIosArShareState,
  type QuickLookState,
} from '../src/ios-ar';

afterEach(() => {
  vi.unstubAllGlobals();
});

interface ZipEntry {
  name: string;
  compressionMethod: number;
  dataOffset: number;
  dataSize: number;
  data: Uint8Array;
}

/** Parses ZIP local file headers directly to validate USDZ uncompressed + 64-byte alignment rules. */
function parseUsdzZip(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let offset = 0;

  while (offset + 30 <= bytes.byteLength) {
    const signature = view.getUint32(offset, true);
    if (signature !== 0x04034b50) break; // End of local file headers (central directory reached)
    const compressionMethod = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const uncompressedSize = view.getUint32(offset + 22, true);
    const fileNameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + fileNameLength));
    const dataOffset = nameStart + fileNameLength + extraLength;
    expect(compressedSize).toBe(uncompressedSize);
    const data = bytes.subarray(dataOffset, dataOffset + compressedSize);
    entries.push({
      name,
      compressionMethod,
      dataOffset,
      dataSize: compressedSize,
      data,
    });
    offset = dataOffset + compressedSize;
  }

  return entries;
}

/** Builds a binary STL box in millimetres (Z-up) spanning [ox..ox+w, oy..oy+d, oz..oz+h]. */
function createBoxStl(
  width: number,
  depth: number,
  height: number,
  origin: [number, number, number] = [0, 0, 0],
): ArrayBuffer {
  const [ox, oy, oz] = origin;
  const v = [
    [ox, oy, oz],
    [ox + width, oy, oz],
    [ox + width, oy + depth, oz],
    [ox, oy + depth, oz],
    [ox, oy, oz + height],
    [ox + width, oy, oz + height],
    [ox + width, oy + depth, oz + height],
    [ox, oy + depth, oz + height],
  ];
  const tris = [
    [0, 2, 1], [0, 3, 2], // bottom (z = oz)
    [4, 5, 6], [4, 6, 7], // top (z = oz + height)
    [0, 1, 5], [0, 5, 4], // front (y = oy)
    [1, 2, 6], [1, 6, 5], // right (x = ox + width)
    [2, 3, 7], [2, 7, 6], // back (y = oy + depth)
    [3, 0, 4], [3, 4, 7], // left (x = ox)
  ];
  const buffer = new ArrayBuffer(84 + tris.length * 50);
  const view = new DataView(buffer);
  new Uint8Array(buffer).set(new TextEncoder().encode('unit-test-box-stl'));
  view.setUint32(80, tris.length, true);
  tris.forEach((tri, index) => {
    const start = 84 + index * 50 + 12;
    const coords = [...v[tri[0]!]!, ...v[tri[1]!]!, ...v[tri[2]!]!];
    coords.forEach((n, c) => view.setFloat32(start + c * 4, n, true));
  });
  return buffer;
}

function parsePointsFromUsda(usda: string): Array<[number, number, number]> {
  const match = usda.match(/point3f\[\]\s+points\s*=\s*\[([\s\S]*?)\]/);
  expect(match, 'points array should exist in geometry USDA').toBeTruthy();
  const points: Array<[number, number, number]> = [];
  const tupleRegex = /\(\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*,\s*([+-]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = tupleRegex.exec(match![1]!))) {
    points.push([Number(m[1]), Number(m[2]), Number(m[3])]);
  }
  return points;
}

function computePointBounds(points: Array<[number, number, number]>) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const [x, y, z] of points) {
    min[0] = Math.min(min[0]!, x);
    min[1] = Math.min(min[1]!, y);
    min[2] = Math.min(min[2]!, z);
    max[0] = Math.max(max[0]!, x);
    max[1] = Math.max(max[1]!, y);
    max[2] = Math.max(max[2]!, z);
  }
  return {
    min: { x: min[0]!, y: min[1]!, z: min[2]! },
    max: { x: max[0]!, y: max[1]!, z: max[2]! },
    size: { x: max[0]! - min[0]!, y: max[1]! - min[1]!, z: max[2]! - min[2]! },
  };
}

function makeRecord(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: overrides.id ?? 'model-1',
    name: overrides.name ?? 'cube-100mm.stl',
    createdAt: '2026-12-04T00:00:00.000Z',
    size: 684,
    dimensions: { width: 100, depth: 100, height: 100 },
    triangles: 12,
    modelUrl: '/api/assets?path=models/model-1.stl',
    format: overrides.format ?? 'stl',
    ...overrides,
  };
}

describe('USDZ export for Apple AR Quick Look', () => {
  it('exports a 100mm STL cube as a valid uncompressed 64-byte-aligned USDZ at 0.1m without double scaling and grounded on y=0', async () => {
    const parsed = parseSTL(createBoxStl(100, 100, 100));
    const originalMinY = parsed.geometry.boundingBox!.min.y;
    expect(originalMinY).toBeCloseTo(-0.05, 5);

    const result = await exportParsedModelToUsdz(parsed, {
      name: 'テスト立方体_100mm.stl',
      format: 'stl',
    });

    expect(result.mimeType).toBe(USDZ_MIME_TYPE);
    expect(result.filename).toBe('テスト立方体_100mm.usdz');
    expect(result.triangles).toBe(12);
    expect(result.dimensionsMeters.width).toBeCloseTo(0.1, 5);
    expect(result.dimensionsMeters.height).toBeCloseTo(0.1, 5);
    expect(result.dimensionsMeters.depth).toBeCloseTo(0.1, 5);
    expect(result.notes).toEqual([]);

    const entries = parseUsdzZip(result.bytes);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0]!.name).toBe('model.usda');

    for (const entry of entries) {
      expect(entry.compressionMethod, `${entry.name} must be uncompressed (STORED)`).toBe(0);
      expect(entry.dataOffset % 64, `${entry.name} data must be 64-byte aligned`).toBe(0);
    }

    const decoder = new TextDecoder();
    const modelUsda = decoder.decode(entries[0]!.data);
    expect(modelUsda).toContain('metersPerUnit = 1');
    expect(modelUsda).toContain('upAxis = "Y"');
    expect(modelUsda).toContain('token preliminary:anchoring:type = "plane"');
    expect(modelUsda).toContain('token preliminary:planeAnchoring:alignment = "horizontal"');
    // Must not include desktop cameras, lights, dimension lines, or shadows
    expect(modelUsda).not.toContain('def Camera');
    expect(modelUsda).not.toContain('Light');
    expect(modelUsda).toContain('matrix4d xformOp:transform = ( (1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0), (0, 0, 0, 1) )');

    const geomEntry = entries.find((e) => e.name.startsWith('geometries/') && e.name.endsWith('.usda'));
    expect(geomEntry).toBeTruthy();
    const geomUsda = decoder.decode(geomEntry!.data);
    const points = parsePointsFromUsda(geomUsda);
    expect(points.length).toBe(36);

    const bounds = computePointBounds(points);
    expect(bounds.size.x).toBeCloseTo(0.1, 5);
    expect(bounds.size.y).toBeCloseTo(0.1, 5);
    expect(bounds.size.z).toBeCloseTo(0.1, 5);
    expect(bounds.min.y).toBeCloseTo(0, 5);
    expect(bounds.max.y).toBeCloseTo(0.1, 5);
    expect((bounds.min.x + bounds.max.x) / 2).toBeCloseTo(0, 5);
    expect((bounds.min.z + bounds.max.z) / 2).toBeCloseTo(0, 5);

    // Original parsed geometry must remain untouched for PC/Quest rendering
    parsed.geometry.computeBoundingBox();
    expect(parsed.geometry.boundingBox!.min.y).toBeCloseTo(originalMinY, 5);
    parsed.geometry.dispose();
  });

  it('preserves CAD Z-up to Y-up mapping accurately for asymmetric shifted STL models', async () => {
    // CAD: width(X)=280mm, depth(Y)=160mm, height(Z)=85.5mm shifted away from origin
    const parsed = parseSTL(createBoxStl(280, 160, 85.5, [10, 20, 30]));
    const result = await exportParsedModelToUsdz(parsed, { name: 'bracket.stl', format: 'stl' });
    const entries = parseUsdzZip(result.bytes);
    const geomEntry = entries.find((e) => e.name.startsWith('geometries/'))!;
    const points = parsePointsFromUsda(new TextDecoder().decode(geomEntry.data));
    const bounds = computePointBounds(points);

    expect(bounds.size.x).toBeCloseTo(0.28, 5);
    expect(bounds.size.y).toBeCloseTo(0.0855, 5);
    expect(bounds.size.z).toBeCloseTo(0.16, 5);
    expect(bounds.min.y).toBeCloseTo(0, 5);
    expect(bounds.max.y).toBeCloseTo(0.0855, 5);
    parsed.geometry.dispose();
  });

  it('supports assembled STEP models and reports exploded-view caveat', async () => {
    const parsed = parseSTL(createBoxStl(50, 40, 20));
    parsed.parts = [
      { name: 'Base', path: ['Asm', 'Base'], start: 0, count: 6 },
      { name: 'Cap', path: ['Asm', 'Cap'], start: 6, count: 6 },
    ];
    const result = await exportParsedModelToUsdz(parsed, { name: 'assembly.step', format: 'step' });
    expect(result.filename).toBe('assembly.usdz');
    expect(result.dimensionsMeters.width).toBeCloseTo(0.05, 5);
    expect(result.dimensionsMeters.height).toBeCloseTo(0.02, 5);
    expect(result.notes.some((n) => n.includes('組立状態'))).toBe(true);
    parsed.geometry.dispose();
  });

  it('exports static GLB scenes with material normalization, strips cameras, and notes animations/double-sided caveats', async () => {
    const box = new BoxGeometry(0.2, 0.1, 0.3);
    const basicMat = new MeshBasicMaterial({ color: 0x336699, side: DoubleSide });
    const mesh = new Mesh(box, basicMat);
    mesh.name = 'Housing';
    mesh.position.set(0, 0.05, 0);

    const glbScene = new Group();
    glbScene.add(mesh);
    // Simulate a stray camera inside a GLB scene that should never enter USDZ
    glbScene.add(new PerspectiveCamera(50, 1, 0.1, 100));

    const parsed: ParsedModel = {
      geometry: box,
      scene: glbScene,
      animations: [new AnimationClip('Spin', 1, [])],
      triangles: 12,
      dimensions: { width: 200, depth: 300, height: 100 },
    };

    const result = await exportParsedModelToUsdz(parsed, { name: 'motor.glb', format: 'glb' });
    const entries = parseUsdzZip(result.bytes);
    const modelUsda = new TextDecoder().decode(entries[0]!.data);

    expect(modelUsda).not.toContain('def Camera');
    expect(modelUsda).toContain('UsdPreviewSurface');
    expect(result.dimensionsMeters.width).toBeCloseTo(0.2, 5);
    expect(result.dimensionsMeters.height).toBeCloseTo(0.1, 5);
    expect(result.dimensionsMeters.depth).toBeCloseTo(0.3, 5);
    expect(result.notes.some((n) => n.includes('アニメーション'))).toBe(true);
    expect(result.notes.some((n) => n.includes('標準材質'))).toBe(true);
    expect(result.notes.some((n) => n.includes('両面材質'))).toBe(true);

    box.dispose();
    basicMat.dispose();
  });

  it('safely falls back to baked static geometry for skinned GLB models', async () => {
    const parsedBase = parseSTL(createBoxStl(60, 60, 120));
    const bone = new Bone();
    const skinnedGeo = new BoxGeometry(0.06, 0.12, 0.06);
    const vertexCount = skinnedGeo.getAttribute('position').count;
    skinnedGeo.setAttribute('skinIndex', new Uint16BufferAttribute(new Uint16Array(vertexCount * 4), 4));
    skinnedGeo.setAttribute('skinWeight', new Float32BufferAttribute(new Float32Array(vertexCount * 4).fill(0.25), 4));
    const mat = new MeshStandardMaterial({ color: 0x8899aa });
    const skinned = new SkinnedMesh(skinnedGeo, mat);
    skinned.add(bone);
    skinned.bind(new Skeleton([bone]));

    const glbScene = new Group();
    glbScene.add(skinned);
    const parsed: ParsedModel = {
      ...parsedBase,
      scene: glbScene,
    };

    const result = await exportParsedModelToUsdz(parsed, { name: 'rigged.glb', format: 'glb' });
    expect(result.bytes.byteLength).toBeGreaterThan(100);
    expect(result.dimensionsMeters.height).toBeCloseTo(0.12, 5);
    expect(result.notes.some((n) => n.includes('スキン'))).toBe(true);

    skinnedGeo.dispose();
    mat.dispose();
    parsedBase.geometry.dispose();
  });

  it('strips non-exportable or unloaded textures safely and reports texture omission caveat', async () => {
    const box = new BoxGeometry(0.1, 0.1, 0.1);
    const mat = new MeshStandardMaterial({ color: 0xffffff });
    // Simulate a texture with an unloaded/non-DOM image object (e.g. DataTexture or empty image)
    mat.map = { isTexture: true, image: { width: 0, height: 0 } } as unknown as MeshStandardMaterial['map'];
    const mesh = new Mesh(box, mat);
    const glbScene = new Group();
    glbScene.add(mesh);

    const parsed: ParsedModel = {
      geometry: box,
      scene: glbScene,
      triangles: 12,
      dimensions: { width: 100, depth: 100, height: 100 },
    };

    const result = await exportParsedModelToUsdz(parsed, { name: 'textured.glb', format: 'glb' });
    expect(result.bytes.byteLength).toBeGreaterThan(100);
    expect(result.notes.some((n) => n.includes('テクスチャ'))).toBe(true);

    box.dispose();
    mat.dispose();
  });

  it('rejects overly complex models above the safe browser USDZ triangle budget', () => {
    const parsed = parseSTL(createBoxStl(10, 10, 10));
    parsed.triangles = MAX_USDZ_TRIANGLES + 1;
    expect(() => prepareUsdzScene(parsed, 'stl')).toThrow(/三角形/);
    parsed.geometry.dispose();
  });

  it('formats Quick Look URLs with allowsContentScaling=0 and sanitizes download filenames', () => {
    expect(buildQuickLookHref('blob:https://qstl.vercel.app/1234')).toBe(
      'blob:https://qstl.vercel.app/1234#allowsContentScaling=0',
    );
    expect(buildQuickLookHref('blob:https://qstl.vercel.app/1234#old', { allowsContentScaling: true })).toBe(
      'blob:https://qstl.vercel.app/1234#allowsContentScaling=1',
    );
    expect(sanitizeUsdzFilename('a/b:c*?.stl')).toBe('a_b_c_.usdz');
    expect(sanitizeUsdzFilename('.stl')).toBe('model.usdz');
    expect(QUICKLOOK_IMAGE_SRC.startsWith('data:image/png;base64,')).toBe(true);
  });
});

describe('Apple AR Quick Look environment detection', () => {
  it('detects supported iPhone Safari, iPadOS desktop-UA Safari, iOS in-app browsers, and unsupported PC/Quest browsers', () => {
    expect(
      detectQuickLookSupport({
        relListSupportsAr: true,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
        maxTouchPoints: 5,
      }),
    ).toEqual({ supported: true, isAppleMobile: true, reason: 'supported' });

    expect(
      detectQuickLookSupport({
        relListSupportsAr: true,
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      }),
    ).toEqual({ supported: true, isAppleMobile: true, reason: 'supported' });

    expect(
      detectQuickLookSupport({
        relListSupportsAr: false,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Line/14.0',
        maxTouchPoints: 5,
      }),
    ).toEqual({ supported: false, isAppleMobile: true, reason: 'open-in-safari' });

    expect(
      detectQuickLookSupport({
        relListSupportsAr: false,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
        platform: 'Win32',
        maxTouchPoints: 0,
      }),
    ).toEqual({ supported: false, isAppleMobile: false, reason: 'unsupported-device' });
  });
});

describe('IOSQuickLookController lifecycle, model switching, retry, and unsupported states', () => {
  it('prevents stale USDZ display on fast model switching and revokes replaced blob URLs immediately', async () => {
    let urlCounter = 0;
    const created: Array<{ url: string; mime: string }> = [];
    const revoked: string[] = [];
    const resolvers: Array<() => void> = [];

    const controller = new IOSQuickLookController({
      environment: { supported: true, isAppleMobile: true, reason: 'supported' },
      schedule: (fn) => fn(),
      createObjectURL: (blob) => {
        const url = `blob:https://qstl.vercel.app/mock-${++urlCounter}`;
        created.push({ url, mime: blob.type });
        return url;
      },
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
      exportUsdz: (_parsed, opts) =>
        new Promise((resolve) => {
          resolvers.push(() =>
            resolve({
              bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
              mimeType: USDZ_MIME_TYPE,
              filename: sanitizeUsdzFilename(opts.name),
              dimensionsMeters: { width: 0.1, height: 0.1, depth: 0.1 },
              triangles: 12,
              notes: [],
            }),
          );
        }),
    });

    const parsedA = parseSTL(createBoxStl(100, 100, 100));
    const parsedB = parseSTL(createBoxStl(50, 50, 50));
    const parsedC = parseSTL(createBoxStl(20, 20, 20));

    expect(controller.getState().status).toBe('no-model');
    expect(controller.getState().href).toBeNull();

    // Start Model A, switch to Model B before A finishes
    controller.setModel({ record: makeRecord({ id: 'A', name: 'modelA.stl' }), parsed: parsedA, uploading: false });
    expect(controller.getState().status).toBe('preparing');

    controller.setModel({ record: makeRecord({ id: 'B', name: 'modelB.stl' }), parsed: parsedB, uploading: false });
    expect(controller.getState().modelId).toBe('B');
    expect(controller.getState().href).toBeNull();

    // Resolve B first, then resolve stale A late
    resolvers[1]!();
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.getState().status).toBe('ready');
    expect(controller.getState().modelId).toBe('B');
    expect(controller.getState().href).toBe('blob:https://qstl.vercel.app/mock-1#allowsContentScaling=0');
    expect(controller.getState().download).toBe('modelB.usdz');
    expect(created[0]!.mime).toBe(USDZ_MIME_TYPE);

    // Late resolution of Model A must be discarded completely
    resolvers[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().modelId).toBe('B');
    expect(controller.getState().href).toBe('blob:https://qstl.vercel.app/mock-1#allowsContentScaling=0');
    expect(created).toHaveLength(1);

    // Switching from ready Model B to Model C must immediately revoke Model B's URL and clear href
    controller.setModel({ record: makeRecord({ id: 'C', name: 'modelC.stl' }), parsed: parsedC, uploading: false });
    expect(revoked).toEqual(['blob:https://qstl.vercel.app/mock-1']);
    expect(controller.getState().status).toBe('preparing');
    expect(controller.getState().href).toBeNull();

    resolvers[2]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().status).toBe('ready');
    expect(controller.getState().href).toBe('blob:https://qstl.vercel.app/mock-2#allowsContentScaling=0');

    // Clearing the model revokes Model C's URL and returns to no-model
    controller.setModel(null);
    expect(revoked).toEqual([
      'blob:https://qstl.vercel.app/mock-1',
      'blob:https://qstl.vercel.app/mock-2',
    ]);
    expect(controller.getState().status).toBe('no-model');
    expect(controller.getState().href).toBeNull();

    controller.dispose();
    parsedA.geometry.dispose();
    parsedB.geometry.dispose();
    parsedC.geometry.dispose();
  });

  it('preserves ready USDZ when a pending local STL saves without optimization, and transitions from waiting-optimization once simplified', async () => {
    let urlCounter = 0;
    const revoked: string[] = [];
    const exportMock = vi.fn(async (_parsed, opts) => ({
      bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      mimeType: USDZ_MIME_TYPE,
      filename: sanitizeUsdzFilename(opts.name),
      dimensionsMeters: { width: 0.1, height: 0.1, depth: 0.1 },
      triangles: 12,
      notes: [],
    }));

    const controller = new IOSQuickLookController({
      environment: { supported: true, isAppleMobile: true, reason: 'supported' },
      schedule: (fn) => fn(),
      createObjectURL: () => `blob:https://qstl.vercel.app/url-${++urlCounter}`,
      revokeObjectURL: (url) => { revoked.push(url); },
      exportUsdz: exportMock,
    });

    const parsedLocal = parseSTL(createBoxStl(100, 100, 100));
    controller.setModel({ record: makeRecord({ id: 'pending-1', name: 'local.stl' }), parsed: parsedLocal, uploading: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().status).toBe('ready');
    expect(exportMock).toHaveBeenCalledTimes(1);

    // Same parsed object after upload completes -> should NOT revoke or regenerate
    controller.setModel({ record: makeRecord({ id: 'saved-1', name: 'local.stl' }), parsed: parsedLocal, uploading: false });
    expect(revoked).toEqual([]);
    expect(exportMock).toHaveBeenCalledTimes(1);
    expect(controller.getState().modelId).toBe('saved-1');
    expect(controller.getState().href).toBe('blob:https://qstl.vercel.app/url-1#allowsContentScaling=0');

    // Huge local STL while uploading -> waits for server optimization instead of failing immediately
    const hugeParsed = parseSTL(createBoxStl(100, 100, 100));
    hugeParsed.triangles = MAX_USDZ_TRIANGLES + 50_000;
    controller.setModel({ record: makeRecord({ id: 'pending-2', name: 'huge.stl', triangles: hugeParsed.triangles }), parsed: hugeParsed, uploading: true });
    expect(controller.getState().status).toBe('waiting-optimization');
    expect(controller.getState().href).toBeNull();

    // If upload fails without simplification, cleanly transitions to unsupported-model (not an infinite wait or crash)
    controller.setModel({ record: makeRecord({ id: 'pending-2', name: 'huge.stl', triangles: hugeParsed.triangles }), parsed: hugeParsed, uploading: false });
    expect(controller.getState().status).toBe('unsupported-model');
    expect(controller.getState().canRetry).toBe(false);
    expect(controller.getState().href).toBeNull();

    // Server returns simplified display copy -> automatically generates USDZ
    const simplifiedParsed = parseSTL(createBoxStl(100, 100, 100));
    controller.setModel({ record: makeRecord({ id: 'saved-2', name: 'huge.stl', triangles: 12 }), parsed: simplifiedParsed, uploading: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().status).toBe('ready');
    expect(controller.getState().href).toBe('blob:https://qstl.vercel.app/url-2#allowsContentScaling=0');

    controller.dispose();
    parsedLocal.geometry.dispose();
    hugeParsed.geometry.dispose();
    simplifiedParsed.geometry.dispose();
  });

  it('handles export failures cleanly and recovers on retry with an explicit re-tap hint', async () => {
    let attempt = 0;
    const states: QuickLookState['status'][] = [];

    const controller = new IOSQuickLookController({
      environment: { supported: true, isAppleMobile: true, reason: 'supported' },
      schedule: (fn) => fn(),
      createObjectURL: () => 'blob:https://qstl.vercel.app/recovered',
      revokeObjectURL: () => {},
      exportUsdz: async (_parsed, opts) => {
        attempt++;
        if (attempt === 1) throw new Error('一時的な変換エラー');
        return {
          bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
          mimeType: USDZ_MIME_TYPE,
          filename: sanitizeUsdzFilename(opts.name),
          dimensionsMeters: { width: 0.1, height: 0.1, depth: 0.1 },
          triangles: 12,
          notes: [],
        };
      },
    });

    controller.subscribe((s) => states.push(s.status));
    const parsed = parseSTL(createBoxStl(100, 100, 100));
    controller.setModel({ record: makeRecord({ id: 'r1', name: 'retry.stl' }), parsed, uploading: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.getState().status).toBe('error');
    expect(controller.getState().canRetry).toBe(true);
    expect(controller.getState().errorDetail).toBe('一時的な変換エラー');
    expect(controller.getState().href).toBeNull();

    controller.retry();
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.getState().status).toBe('ready');
    expect(controller.getState().requiresRetapHint).toBe(true);
    expect(controller.getState().href).toBe('blob:https://qstl.vercel.app/recovered#allowsContentScaling=0');
    expect(states).toEqual(['no-model', 'preparing', 'error', 'preparing', 'ready']);

    controller.dispose();
    parsed.geometry.dispose();
  });

  it('skips USDZ generation and exposes clear status on unsupported PC and iOS in-app browsers', () => {
    const exportMock = vi.fn();
    const parsed = parseSTL(createBoxStl(100, 100, 100));

    const pcController = new IOSQuickLookController({
      environment: { supported: false, isAppleMobile: false, reason: 'unsupported-device' },
      exportUsdz: exportMock,
    });
    pcController.setModel({ record: makeRecord(), parsed, uploading: false });
    expect(pcController.getState().status).toBe('unsupported-device');
    expect(pcController.getState().href).toBeNull();
    expect(pcController.getState().message).toContain('iPhone / iPad');
    expect(exportMock).not.toHaveBeenCalled();

    const webviewController = new IOSQuickLookController({
      environment: { supported: false, isAppleMobile: true, reason: 'open-in-safari' },
      exportUsdz: exportMock,
    });
    webviewController.setModel({ record: makeRecord(), parsed, uploading: false });
    expect(webviewController.getState().status).toBe('open-in-safari');
    expect(webviewController.getState().href).toBeNull();
    expect(webviewController.getState().message).toContain('Safari');
    expect(exportMock).not.toHaveBeenCalled();

    pcController.dispose();
    webviewController.dispose();
    parsed.geometry.dispose();
  });
});

describe('iPhone / iPad AR model-specific QR code, URL encoding, clipboard copy, and Quest parity', () => {
  it('builds safe model-specific AR URLs anchored to the public production URL while keeping Quest share links unchanged', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    expect(buildIosArModelURL(uuid)).toBe(`${APP_URL}?ar=1&model=${uuid}`);
    expect(buildIosArModelURL(uuid, 'https://stl-room-preview.vercel.app/?old=1#hash')).toBe(
      `${APP_URL}?ar=1&model=${uuid}`,
    );
    expect(buildIosArModelURL(uuid, 'https://localhost:8081/')).toBe(`${APP_URL}?ar=1&model=${uuid}`);
    expect(buildIosArModelURL(uuid, 'https://192.168.1.25:8081/?ar=1&model=other')).toBe(
      `https://192.168.1.25:8081/?ar=1&model=${uuid}`,
    );

    // Special query characters in model ID are safely percent-encoded and round-trip without injection
    const trickyId = 'model+1&ar=0=extra%20id';
    const encodedUrl = buildIosArModelURL(trickyId, 'https://qstl.vercel.app/');
    expect(encodedUrl).toBe('https://qstl.vercel.app/?ar=1&model=model%2B1%26ar%3D0%3Dextra%2520id');
    expect(parseIosArLaunchURL(encodedUrl!)).toEqual({
      requested: true,
      modelId: trickyId,
      invalidReason: null,
    });

    // Rejects unsaved pending IDs, empty values, path-like strings, and malformed percent escapes
    expect(isSavedModelId('pending-550e8400-e29b-41d4-a716-446655440000')).toBe(false);
    expect(buildIosArModelURL('pending-1234')).toBeNull();
    expect(buildIosArModelURL('')).toBeNull();
    expect(buildIosArModelURL('../secret')).toBeNull();
    expect(parseIosArLaunchURL('https://qstl.vercel.app/')).toEqual({
      requested: false,
      modelId: null,
      invalidReason: null,
    });
    expect(parseIosArLaunchURL('https://qstl.vercel.app/?ar=1')).toEqual({
      requested: true,
      modelId: null,
      invalidReason: 'missing-id',
    });
    expect(parseIosArLaunchURL('https://qstl.vercel.app/?ar=1&model=')).toEqual({
      requested: true,
      modelId: null,
      invalidReason: 'invalid-id',
    });
    expect(parseIosArLaunchURL('https://qstl.vercel.app/?ar=1&model=pending-123')).toEqual({
      requested: true,
      modelId: null,
      invalidReason: 'invalid-id',
    });
    expect(parseIosArLaunchURL('https://qstl.vercel.app/?ar=1&model=%E0%A4%A')).toEqual({
      requested: true,
      modelId: null,
      invalidReason: 'invalid-id',
    });

    // Existing Quest share link behavior remains untouched
    expect(getShareURL('https://qstl.vercel.app/?ar=1&model=550e8400-e29b-41d4-a716-446655440000')).toBe(APP_URL);
    expect(getShareURL('https://stl-room-branch.vercel.app/?ar=1&model=foo')).toBe(APP_URL);
    expect(getShareURL('https://192.168.1.25:8081/?ar=1&model=foo')).toBe('https://192.168.1.25:8081/');
  });

  it('shows QR on unsupported PC devices, updates QR matrix on model switch, and disables QR for unsaved or failed saves', () => {
    const pcEnv = { supported: false, isAppleMobile: false, reason: 'unsupported-device' as const };
    const inAppEnv = { supported: false, isAppleMobile: true, reason: 'open-in-safari' as const };
    const modelA = makeRecord({ id: '11111111-1111-4111-8111-111111111111', name: 'part-a.stl' });
    const modelB = makeRecord({ id: '22222222-2222-4222-8222-222222222222', name: 'part-b.stl' });
    const pending = makeRecord({ id: 'pending-33333333-3333-4333-8333-333333333333', name: 'local.stl' });

    // No model selected -> QR disabled
    const emptyState = resolveIosArShareState({
      environment: pcEnv,
      activeModel: null,
      saveState: 'unsaved',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(emptyState.status).toBe('no-model');
    expect(emptyState.qrEnabled).toBe(false);
    expect(emptyState.copyEnabled).toBe(false);
    expect(emptyState.url).toBeNull();
    expect(emptyState.showQuestLink).toBe(true);

    // Uploading / saving -> QR disabled until saved
    const savingState = resolveIosArShareState({
      environment: pcEnv,
      activeModel: pending,
      saveState: 'saving',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(savingState.status).toBe('saving');
    expect(savingState.qrEnabled).toBe(false);
    expect(savingState.copyEnabled).toBe(false);
    expect(savingState.url).toBeNull();
    expect(savingState.message).toContain('保存');

    // Unsaved / save-failed -> QR disabled with explicit save guidance
    const unsavedState = resolveIosArShareState({
      environment: pcEnv,
      activeModel: pending,
      saveState: 'unsaved',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(unsavedState.status).toBe('unsaved');
    expect(unsavedState.qrEnabled).toBe(false);
    expect(unsavedState.copyEnabled).toBe(false);
    expect(unsavedState.message).toContain('未保存');

    const failedState = resolveIosArShareState({
      environment: pcEnv,
      activeModel: pending,
      saveState: 'save-failed',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(failedState.status).toBe('save-failed');
    expect(failedState.qrEnabled).toBe(false);
    expect(failedState.copyEnabled).toBe(false);
    expect(failedState.message).toContain('保存に失敗');

    // Saved Model A -> QR enabled with Model A URL; actual QR matrix encodes exact URL
    const stateA = resolveIosArShareState({
      environment: pcEnv,
      activeModel: modelA,
      saveState: 'saved',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(stateA.status).toBe('ready');
    expect(stateA.qrEnabled).toBe(true);
    expect(stateA.copyEnabled).toBe(true);
    expect(stateA.url).toBe(`https://qstl.vercel.app/?ar=1&model=${modelA.id}`);
    expect(stateA.showQuestLink).toBe(true);

    // Switching active model from A -> B updates URL and produces a distinct QR matrix
    const stateB = resolveIosArShareState({
      environment: pcEnv,
      activeModel: modelB,
      saveState: 'saved',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(stateB.status).toBe('ready');
    expect(stateB.qrEnabled).toBe(true);
    expect(stateB.url).toBe(`https://qstl.vercel.app/?ar=1&model=${modelB.id}`);
    expect(stateB.url).not.toBe(stateA.url);

    const qrA = QRCode.create(stateA.url!, { errorCorrectionLevel: 'M' });
    const qrB = QRCode.create(stateB.url!, { errorCorrectionLevel: 'M' });
    expect(qrA.modules.size).toBeGreaterThan(20);
    expect(Buffer.from(qrA.modules.data)).not.toEqual(Buffer.from(qrB.modules.data));

    // iOS in-app browser: QR hidden (already on iOS), model-specific URL copy enabled
    const inAppState = resolveIosArShareState({
      environment: inAppEnv,
      activeModel: modelB,
      saveState: 'saved',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(inAppState.status).toBe('ready');
    expect(inAppState.qrEnabled).toBe(false);
    expect(inAppState.copyEnabled).toBe(true);
    expect(inAppState.url).toBe(stateB.url);
    expect(inAppState.showQuestLink).toBe(false);
  });

  it('copies the active model-specific AR URL to clipboard and no-ops safely when QR/URL is disabled', async () => {
    const written: string[] = [];
    const clipboard = {
      writeText: vi.fn(async (value: string) => {
        written.push(value);
      }),
    };

    const disabledShare = resolveIosArShareState({
      environment: { supported: false, isAppleMobile: false, reason: 'unsupported-device' },
      activeModel: makeRecord({ id: 'pending-1' }),
      saveState: 'save-failed',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(await copyTextToClipboard(disabledShare.url, clipboard)).toBe(false);
    expect(written).toEqual([]);

    const readyShare = resolveIosArShareState({
      environment: { supported: false, isAppleMobile: false, reason: 'unsupported-device' },
      activeModel: makeRecord({ id: '44444444-4444-4444-8444-444444444444' }),
      saveState: 'saved',
      currentHref: 'https://qstl.vercel.app/',
    });
    expect(await copyTextToClipboard(readyShare.url, clipboard)).toBe(true);
    expect(written).toEqual(['https://qstl.vercel.app/?ar=1&model=44444444-4444-4444-8444-444444444444']);
  });
});

describe('iPhone / iPad AR deep-link resolution: delayed library fetch, URL reload, deletion, and missing/invalid IDs', () => {
  it('waits for delayed library fetch, selects the exact requested model (not models[0]), prepares USDZ without auto-launching, and survives URL reload', async () => {
    const modelFirst = makeRecord({ id: '11111111-1111-4111-8111-111111111111', name: 'first-latest.stl' });
    const modelTarget = makeRecord({ id: '22222222-2222-4222-8222-222222222222', name: 'target-bracket.stl' });
    const deepLinkUrl = buildIosArModelURL(modelTarget.id, 'https://qstl.vercel.app/')!;

    // Simulate delayed /api/models response
    let resolveLibraryFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveLibraryFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const library = new ModelLibrary();
    const session = new IosArDeepLinkSession(deepLinkUrl);
    expect(session.getState().phase).toBe('loading-library');
    expect(session.getState().blockAutoSelect).toBe(true);
    expect(session.getState().shouldOpenDialog).toBe(true);
    expect(session.getState().selectedModel).toBeNull();

    // Start delayed library refresh
    const refreshPromise = library.refresh();
    expect(session.getState().phase).toBe('loading-library');

    resolveLibraryFetch(
      Response.json({
        models: [modelFirst, modelTarget],
        storage: 'cloud',
        limits: { maxFileBytes: 50 * 1024 * 1024, maxModels: 100 },
      }),
    );
    const models = await refreshPromise;

    // After delayed library arrives, explicitly selects modelTarget (NOT modelFirst)
    const resolved = session.onLibraryLoaded(models);
    expect(resolved.phase).toBe('loading-model');
    expect(resolved.selectedModel?.id).toBe(modelTarget.id);
    expect(resolved.selectedModel?.id).not.toBe(modelFirst.id);
    expect(resolved.shouldOpenDialog).toBe(true);

    // Prepare USDZ on iPhone Safari: controller becomes ready for user tap (never auto-invokes Quick Look)
    const parsedTarget = parseSTL(createBoxStl(120, 60, 40));
    const controller = new IOSQuickLookController({
      environment: { supported: true, isAppleMobile: true, reason: 'supported' },
      schedule: (fn) => fn(),
      createObjectURL: () => 'blob:https://qstl.vercel.app/target-usdz',
      revokeObjectURL: () => {},
      exportUsdz: async (_p, opts) => ({
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
        mimeType: USDZ_MIME_TYPE,
        filename: sanitizeUsdzFilename(opts.name),
        dimensionsMeters: { width: 0.12, height: 0.04, depth: 0.06 },
        triangles: 12,
        notes: [],
      }),
    });

    session.onModelDisplayed(modelTarget);
    controller.setModel({ record: modelTarget, parsed: parsedTarget, uploading: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(session.getState().phase).toBe('ready');
    expect(session.getState().shouldOpenDialog).toBe(true);
    expect(controller.getState().status).toBe('ready');
    expect(controller.getState().modelId).toBe(modelTarget.id);
    expect(controller.getState().href).toBe('blob:https://qstl.vercel.app/target-usdz#allowsContentScaling=0');

    // Simulate URL reload with the exact same deep-link URL: fresh session resolves modelTarget again
    const reloadedSession = new IosArDeepLinkSession(deepLinkUrl);
    expect(reloadedSession.getState().phase).toBe('loading-library');
    const afterReload = reloadedSession.onLibraryLoaded([modelFirst, modelTarget]);
    expect(afterReload.phase).toBe('loading-model');
    expect(afterReload.selectedModel?.id).toBe(modelTarget.id);
    expect(afterReload.shouldOpenDialog).toBe(true);

    controller.dispose();
    parsedTarget.geometry.dispose();
  });

  it('explicitly errors on deleted, missing, or invalid model IDs without falling back to another model', async () => {
    const otherModel = makeRecord({ id: '11111111-1111-4111-8111-111111111111', name: 'other.stl' });
    const deletedModel = makeRecord({ id: '99999999-9999-4999-8999-999999999999', name: 'will-delete.stl' });

    // 1. Invalid ID in URL -> immediate invalid-id error, blocks auto-select even after library loads
    const invalidSession = new IosArDeepLinkSession('https://qstl.vercel.app/?ar=1&model=pending-local');
    expect(invalidSession.getState().phase).toBe('invalid-id');
    expect(invalidSession.getState().blockAutoSelect).toBe(true);
    expect(invalidSession.getState().errorMessage).toContain('無効');
    const afterInvalidLib = invalidSession.onLibraryLoaded([otherModel]);
    expect(afterInvalidLib.phase).toBe('invalid-id');
    expect(afterInvalidLib.selectedModel).toBeNull();
    expect(afterInvalidLib.blockAutoSelect).toBe(true);

    // 2. Nonexistent / already-deleted ID -> not-found error, never selects otherModel
    const missingUrl = buildIosArModelURL(deletedModel.id, 'https://qstl.vercel.app/')!;
    const missingSession = new IosArDeepLinkSession(missingUrl);
    const missingState = missingSession.onLibraryLoaded([otherModel]);
    expect(missingState.phase).toBe('not-found');
    expect(missingState.selectedModel).toBeNull();
    expect(missingState.blockAutoSelect).toBe(true);
    expect(missingState.shouldOpenDialog).toBe(true);
    expect(missingState.errorMessage).toContain('削除されたか');

    // Share QR state with targetError also disables QR & copy so wrong model is never shared
    const errShare = resolveIosArShareState({
      environment: { supported: false, isAppleMobile: false, reason: 'unsupported-device' },
      activeModel: null,
      saveState: 'unsaved',
      targetError: missingState.errorMessage,
      currentHref: missingUrl,
    });
    expect(errShare.status).toBe('target-error');
    expect(errShare.qrEnabled).toBe(false);
    expect(errShare.copyEnabled).toBe(false);
    expect(errShare.url).toBeNull();

    // 3. Model exists initially, then gets deleted on subsequent library refresh -> transitions to deleted error, revokes USDZ, never falls back to otherModel
    const revoked: string[] = [];
    const controller = new IOSQuickLookController({
      environment: { supported: true, isAppleMobile: true, reason: 'supported' },
      schedule: (fn) => fn(),
      createObjectURL: () => 'blob:https://qstl.vercel.app/to-delete',
      revokeObjectURL: (url) => { revoked.push(url); },
      exportUsdz: async (_p, opts) => ({
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
        mimeType: USDZ_MIME_TYPE,
        filename: sanitizeUsdzFilename(opts.name),
        dimensionsMeters: { width: 0.1, height: 0.1, depth: 0.1 },
        triangles: 12,
        notes: [],
      }),
    });

    const parsed = parseSTL(createBoxStl(100, 100, 100));
    const liveSession = new IosArDeepLinkSession(missingUrl);
    expect(liveSession.onLibraryLoaded([otherModel, deletedModel]).selectedModel?.id).toBe(deletedModel.id);
    liveSession.onModelDisplayed(deletedModel);
    controller.setModel({ record: deletedModel, parsed, uploading: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getState().status).toBe('ready');

    // Model is now deleted from library
    const afterDelete = liveSession.onLibraryLoaded([otherModel]);
    expect(afterDelete.phase).toBe('deleted');
    expect(afterDelete.selectedModel).toBeNull();
    expect(afterDelete.blockAutoSelect).toBe(true);
    expect(afterDelete.shouldOpenDialog).toBe(true);
    expect(afterDelete.errorMessage).toContain('削除されました');

    // Clearing active model revokes old USDZ immediately
    controller.setModel(null);
    expect(revoked).toEqual(['blob:https://qstl.vercel.app/to-delete']);
    expect(controller.getState().href).toBeNull();

    // Reloading the deleted model URL still explicitly reports not-found without showing otherModel
    const reloadedDeleted = new IosArDeepLinkSession(missingUrl);
    const reloadedState = reloadedDeleted.onLibraryLoaded([otherModel]);
    expect(reloadedState.phase).toBe('not-found');
    expect(reloadedState.selectedModel).toBeNull();
    expect(reloadedState.blockAutoSelect).toBe(true);

    controller.dispose();
    parsed.geometry.dispose();
  });
});
