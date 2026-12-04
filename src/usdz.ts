import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Quaternion,
  SkinnedMesh,
  Texture,
  Vector3,
} from '@iwsdk/core';
import type { ParsedModel } from './model';

export const USDZ_MIME_TYPE = 'model/vnd.usdz+zip';
export const MAX_USDZ_TRIANGLES = 250_000;

export type ExportableModelFormat = 'stl' | 'step' | 'glb';

export interface UsdzBuildOptions {
  name: string;
  format?: ExportableModelFormat;
  maxTextureSize?: number;
}

export interface UsdzBuildResult {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: typeof USDZ_MIME_TYPE;
  filename: string;
  dimensionsMeters: { width: number; height: number; depth: number };
  triangles: number;
  notes: string[];
}

export interface PreparedUsdzScene {
  root: Group;
  dimensionsMeters: { width: number; height: number; depth: number };
  triangles: number;
  notes: string[];
  cleanup: () => void;
}

const TEXTURE_SLOTS = [
  'map',
  'emissiveMap',
  'normalMap',
  'aoMap',
  'roughnessMap',
  'metalnessMap',
  'alphaMap',
  'clearcoatMap',
  'clearcoatRoughnessMap',
] as const;

export function inferModelFormat(name: string, explicit?: ExportableModelFormat): ExportableModelFormat {
  if (explicit) return explicit;
  if (/\.glb$/i.test(name)) return 'glb';
  if (/\.(step|stp)$/i.test(name)) return 'step';
  return 'stl';
}

export function sanitizeUsdzFilename(name: string): string {
  const base = name
    .replace(/\.(stl|step|stp|glb|usdz)$/i, '')
    .replace(/[/\\?%*:|"<>#\r\n]+/g, '_')
    .trim()
    .slice(0, 120);
  return `${base || 'model'}.usdz`;
}

export function buildQuickLookHref(
  objectUrl: string,
  options: { allowsContentScaling?: boolean } = {},
): string {
  const scaling = options.allowsContentScaling ? 1 : 0;
  const base = objectUrl.split('#')[0] ?? objectUrl;
  return `${base}#allowsContentScaling=${scaling}`;
}

export function collectModelCaveats(
  parsed: ParsedModel,
  format: ExportableModelFormat,
): string[] {
  const notes: string[] = [];
  if (format === 'step' && parsed.parts && parsed.parts.length > 1) {
    notes.push('STEPは組立状態で実寸AR表示します（爆発図の分離は反映されません）。');
  }
  if (format === 'glb' && parsed.animations && parsed.animations.length > 0) {
    notes.push('GLBのアニメーションはAR Quick Lookでは再生されず、初期姿勢の静止モデルで表示されます。');
  }
  return notes;
}

function createDefaultArMaterial(): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: 0xb8bfc1,
    metalness: 0.08,
    roughness: 0.47,
  });
}

function isExportableTexture(texture: unknown): texture is Texture {
  if (!texture || typeof texture !== 'object') return false;
  const candidate = texture as Texture & { isCompressedTexture?: boolean; image?: unknown };
  if (candidate.isCompressedTexture) return false;
  if (typeof document === 'undefined') return false;
  const image = candidate.image as { width?: unknown; height?: unknown } | null | undefined;
  const validSource =
    (typeof HTMLImageElement !== 'undefined' && image instanceof HTMLImageElement) ||
    (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement) ||
    (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas) ||
    (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap);
  if (!validSource || !image) return false;
  return (
    typeof image.width === 'number' &&
    typeof image.height === 'number' &&
    Number.isFinite(image.width) &&
    Number.isFinite(image.height) &&
    image.width > 0 &&
    image.height > 0
  );
}

/**
 * Copies parsed geometry (already in metres, Y-up) and shifts it so X/Z are centered
 * at 0 and the bottom rests flush on y = 0 for horizontal plane placement in AR Quick Look.
 */
function createGroundedGeometry(source: BufferGeometry): {
  geometry: BufferGeometry;
  dimensionsMeters: { width: number; height: number; depth: number };
} {
  const positionAttr = source.getAttribute('position');
  if (!positionAttr || positionAttr.count < 3) {
    throw new Error('AR表示できる形状データが見つかりませんでした。');
  }
  const indexAttr = source.getIndex();
  const vertexCount = indexAttr ? indexAttr.count : positionAttr.count;
  if (vertexCount < 3 || vertexCount % 3 !== 0) {
    throw new Error('三角形メッシュの形式が不正なためARデータを作成できません。');
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positionAttr.count; i++) {
    const x = positionAttr.getX(i);
    const y = positionAttr.getY(i);
    const z = positionAttr.getZ(i);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error('モデルに無効な座標が含まれているためARデータを作成できません。');
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const width = maxX - minX;
  const height = maxY - minY;
  const depth = maxZ - minZ;
  if (Math.max(width, height, depth) <= 0) {
    throw new Error('大きさのないモデルはAR表示できません。');
  }

  const centerX = (minX + maxX) / 2;
  const centerZ = (minZ + maxZ) / 2;
  const shifted = new Float32Array(positionAttr.count * 3);
  for (let i = 0; i < positionAttr.count; i++) {
    shifted[i * 3] = positionAttr.getX(i) - centerX;
    shifted[i * 3 + 1] = positionAttr.getY(i) - minY;
    shifted[i * 3 + 2] = positionAttr.getZ(i) - centerZ;
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(shifted, 3));
  if (indexAttr) {
    geometry.setIndex(indexAttr.clone());
  }

  const normalAttr = source.getAttribute('normal');
  if (normalAttr && normalAttr.count === positionAttr.count && normalAttr instanceof BufferAttribute) {
    geometry.setAttribute('normal', normalAttr.clone());
  } else {
    geometry.computeVertexNormals();
  }

  const colorAttr = source.getAttribute('color');
  if (colorAttr && colorAttr.count === positionAttr.count && colorAttr instanceof BufferAttribute) {
    geometry.setAttribute('color', colorAttr.clone());
  }

  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return {
    geometry,
    dimensionsMeters: { width, height, depth },
  };
}

function normalizeMaterialForUsdz(
  source: Material,
  flags: { simplifiedMaterial: boolean; omittedTexture: boolean; doubleSided: boolean },
): MeshStandardMaterial {
  if (source.side === DoubleSide) {
    flags.doubleSided = true;
  }

  if ((source as MeshStandardMaterial).isMeshStandardMaterial) {
    const clone = (source as MeshStandardMaterial).clone();
    const record = clone as unknown as Record<string, unknown>;
    for (const slot of TEXTURE_SLOTS) {
      const value = record[slot];
      if (value && !isExportableTexture(value)) {
        record[slot] = null;
        flags.omittedTexture = true;
      }
    }
    return clone;
  }

  flags.simplifiedMaterial = true;
  const raw = source as Material & {
    color?: Color;
    map?: Texture | null;
    emissive?: Color;
    emissiveMap?: Texture | null;
    emissiveIntensity?: number;
  };
  const next = new MeshStandardMaterial({
    color: raw.color ? raw.color.clone() : new Color(0xb8bfc1),
    roughness: 0.65,
    metalness: 0.05,
    opacity: source.opacity,
    transparent: source.transparent,
    alphaTest: source.alphaTest,
  });
  if (raw.map) {
    if (isExportableTexture(raw.map)) next.map = raw.map;
    else flags.omittedTexture = true;
  }
  if (raw.emissive) next.emissive = raw.emissive.clone();
  if (typeof raw.emissiveIntensity === 'number') next.emissiveIntensity = raw.emissiveIntensity;
  if (raw.emissiveMap) {
    if (isExportableTexture(raw.emissiveMap)) next.emissiveMap = raw.emissiveMap;
    else flags.omittedTexture = true;
  }
  return next;
}

function canExportSceneDirectly(scene: Group): boolean {
  let supported = true;
  let meshCount = 0;
  scene.updateMatrixWorld(true);
  scene.traverseVisible((node: Object3D) => {
    if (!supported) return;
    if (node instanceof SkinnedMesh) {
      supported = false;
      return;
    }
    if (!(node instanceof Mesh)) return;
    meshCount++;
    if (node.morphTargetInfluences && node.morphTargetInfluences.length > 0) {
      supported = false;
      return;
    }
    if (Array.isArray(node.material)) {
      supported = false;
      return;
    }
    if (node.matrixWorld.determinant() <= 0) {
      supported = false;
      return;
    }
    const pos = node.geometry?.getAttribute('position');
    const idx = node.geometry?.getIndex();
    const count = idx ? idx.count : pos?.count ?? 0;
    if (!pos || count < 3 || count % 3 !== 0) {
      supported = false;
    }
  });
  return supported && meshCount > 0;
}

/**
 * Builds an isolated, clean, Y-up, metres-scale Three.js scene containing ONLY the
 * static model resting on y = 0. Never includes cameras, lights, grids, dimension
 * lines, shadow planes, desktop auto-rotation, or exploded offsets.
 */
export function prepareUsdzScene(
  parsed: ParsedModel,
  format: ExportableModelFormat = 'stl',
): PreparedUsdzScene {
  if (!Number.isFinite(parsed.triangles) || parsed.triangles <= 0) {
    throw new Error('AR表示できる形状データが見つかりませんでした。');
  }
  if (parsed.triangles > MAX_USDZ_TRIANGLES) {
    throw new Error(
      `モデルが複雑すぎるためARデータを作成できません（上限 ${MAX_USDZ_TRIANGLES.toLocaleString('ja-JP')} 三角形）。簡略化したファイルをお試しください。`,
    );
  }

  const notes = collectModelCaveats(parsed, format);
  const disposables: Array<{ dispose: () => void }> = [];
  const root = new Group();
  root.name = 'ARRoot';

  const cleanup = () => {
    for (const item of disposables) item.dispose();
    disposables.length = 0;
  };

  if (parsed.scene && canExportSceneDirectly(parsed.scene)) {
    parsed.scene.updateMatrixWorld(true);
    const bounds = new Box3();
    const meshBox = new Box3();
    const meshes: Mesh[] = [];
    parsed.scene.traverseVisible((node) => {
      if (!(node instanceof Mesh)) return;
      meshBox.setFromObject(node, true);
      if (meshBox.isEmpty()) return;
      bounds.union(meshBox);
      meshes.push(node);
    });

    const size = bounds.getSize(new Vector3());
    if (!bounds.isEmpty() && Number.isFinite(size.x) && Number.isFinite(size.y) && Number.isFinite(size.z) && Math.max(size.x, size.y, size.z) > 0) {
      const center = bounds.getCenter(new Vector3());
      const groundGroup = new Group();
      groundGroup.name = 'Model';
      groundGroup.position.set(-center.x, -bounds.min.y, -center.z);

      const flags = { simplifiedMaterial: false, omittedTexture: false, doubleSided: false };
      const position = new Vector3();
      const quaternion = new Quaternion();
      const scale = new Vector3();
      const worldMatrix = new Matrix4();

      for (const [index, sourceMesh] of meshes.entries()) {
        const geometry = sourceMesh.geometry.clone();
        if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
        disposables.push(geometry);

        const material = normalizeMaterialForUsdz(sourceMesh.material as Material, flags);
        disposables.push(material);

        const clone = new Mesh(geometry, material);
        clone.name = sourceMesh.name || `Part_${index + 1}`;
        worldMatrix.copy(sourceMesh.matrixWorld);
        worldMatrix.decompose(position, quaternion, scale);
        clone.position.copy(position);
        clone.quaternion.copy(quaternion);
        clone.scale.copy(scale);
        groundGroup.add(clone);
      }

      if (flags.simplifiedMaterial) {
        notes.push('一部の材質はAR Quick Look用に標準材質へ変換しています。');
      }
      if (flags.omittedTexture) {
        notes.push('一部のテクスチャはAR Quick Look用変換では省略されます。');
      }
      if (flags.doubleSided) {
        notes.push('両面材質はAR Quick Lookでは片面表示になる場合があります。');
      }

      root.add(groundGroup);
      root.updateMatrixWorld(true);

      return {
        root,
        dimensionsMeters: { width: size.x, height: size.y, depth: size.z },
        triangles: parsed.triangles,
        notes,
        cleanup,
      };
    }
  }

  if (parsed.scene) {
    notes.push('複雑なGLB構造（スキン・モーフ・複数材質等）のため、静止形状として実寸AR表示します。');
  }

  const { geometry, dimensionsMeters } = createGroundedGeometry(parsed.geometry);
  const material = createDefaultArMaterial();
  disposables.push(geometry, material);

  const mesh = new Mesh(geometry, material);
  mesh.name = 'Model';
  root.add(mesh);
  root.updateMatrixWorld(true);

  return {
    root,
    dimensionsMeters,
    triangles: parsed.triangles,
    notes,
    cleanup,
  };
}

export async function exportParsedModelToUsdz(
  parsed: ParsedModel,
  options: UsdzBuildOptions,
): Promise<UsdzBuildResult> {
  const format = inferModelFormat(options.name, options.format);
  const prepared = prepareUsdzScene(parsed, format);
  try {
    const { USDZExporter } = await import('three/addons/exporters/USDZExporter.js');
    const exporter = new USDZExporter();
    const bytes = await exporter.parseAsync(prepared.root, {
      includeAnchoringProperties: true,
      ar: {
        anchoring: { type: 'plane' },
        planeAnchoring: { alignment: 'horizontal' },
      },
      onlyVisible: true,
      quickLookCompatible: true,
      maxTextureSize: options.maxTextureSize ?? 1024,
    });

    if (
      bytes.byteLength < 4 ||
      bytes[0] !== 0x50 ||
      bytes[1] !== 0x4b ||
      bytes[2] !== 0x03 ||
      bytes[3] !== 0x04
    ) {
      throw new Error('生成されたUSDZデータの検証に失敗しました。');
    }

    return {
      bytes,
      mimeType: USDZ_MIME_TYPE,
      filename: sanitizeUsdzFilename(options.name),
      dimensionsMeters: prepared.dimensionsMeters,
      triangles: prepared.triangles,
      notes: prepared.notes,
    };
  } finally {
    prepared.cleanup();
  }
}
