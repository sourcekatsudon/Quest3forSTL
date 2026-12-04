import type { ModelRecord } from '../shared/models';
import type { ParsedModel } from './model';
import {
  MAX_USDZ_TRIANGLES,
  USDZ_MIME_TYPE,
  buildQuickLookHref,
  collectModelCaveats,
  exportParsedModelToUsdz,
  inferModelFormat,
  sanitizeUsdzFilename,
  type ExportableModelFormat,
  type UsdzBuildOptions,
  type UsdzBuildResult,
} from './usdz';

/** Minimal 1x1 transparent PNG so <a rel="ar"> always contains a valid raster <img> child for iOS Safari. */
export const QUICKLOOK_IMAGE_SRC =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export interface QuickLookEnvironment {
  supported: boolean;
  isAppleMobile: boolean;
  reason: 'supported' | 'open-in-safari' | 'unsupported-device';
}

export type QuickLookStatus =
  | 'no-model'
  | 'unsupported-device'
  | 'open-in-safari'
  | 'waiting-optimization'
  | 'preparing'
  | 'ready'
  | 'unsupported-model'
  | 'error';

export interface QuickLookModelInput {
  record: ModelRecord;
  parsed: ParsedModel;
  uploading: boolean;
}

export interface QuickLookState {
  status: QuickLookStatus;
  environment: QuickLookEnvironment;
  modelId: string | null;
  modelName: string | null;
  format: ExportableModelFormat | null;
  href: string | null;
  download: string | null;
  message: string;
  notes: string[];
  errorDetail: string | null;
  canRetry: boolean;
  requiresRetapHint: boolean;
}

export interface QuickLookControllerOptions {
  environment?: QuickLookEnvironment;
  exportUsdz?: (parsed: ParsedModel, options: UsdzBuildOptions) => Promise<UsdzBuildResult>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  schedule?: (fn: () => void) => void;
}

export function detectQuickLookSupport(overrides?: {
  relListSupportsAr?: boolean;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}): QuickLookEnvironment {
  const userAgent =
    overrides?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const platform =
    overrides?.platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  const maxTouchPoints =
    overrides?.maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints ?? 0 : 0);

  let relListSupportsAr = overrides?.relListSupportsAr;
  if (relListSupportsAr === undefined) {
    if (typeof document !== 'undefined') {
      const anchor = document.createElement('a');
      relListSupportsAr = Boolean(anchor.relList && typeof anchor.relList.supports === 'function' && anchor.relList.supports('ar'));
    } else {
      relListSupportsAr = false;
    }
  }

  const isAppleMobile =
    /iPhone|iPad|iPod/i.test(userAgent) ||
    ((/Macintosh/i.test(userAgent) || /Mac/i.test(platform)) && maxTouchPoints > 1);

  if (relListSupportsAr) {
    return { supported: true, isAppleMobile, reason: 'supported' };
  }
  if (isAppleMobile) {
    return { supported: false, isAppleMobile: true, reason: 'open-in-safari' };
  }
  return { supported: false, isAppleMobile: false, reason: 'unsupported-device' };
}

function noModelMessage(env: QuickLookEnvironment): string {
  if (env.supported) {
    return 'STLなどのモデルを選ぶと、実寸（1:1）でAR表示できます。';
  }
  if (env.reason === 'open-in-safari') {
    return 'iPhone / iPadのSafariで開き、モデルを選ぶと実寸AR表示できます。';
  }
  return 'モデルを追加または選択し、iPhone / iPadのSafariで開くと実寸AR表示できます。';
}

export class IOSQuickLookController {
  private readonly environment: QuickLookEnvironment;
  private readonly exportUsdz: (parsed: ParsedModel, options: UsdzBuildOptions) => Promise<UsdzBuildResult>;
  private readonly createObjectURL: (blob: Blob) => string;
  private readonly revokeObjectURL: (url: string) => void;
  private readonly schedule: (fn: () => void) => void;
  private readonly listeners = new Set<(state: QuickLookState) => void>();

  private state: QuickLookState;
  private current: QuickLookModelInput | null = null;
  private activeObjectUrl: string | null = null;
  private version = 0;
  private disposed = false;

  constructor(options: QuickLookControllerOptions = {}) {
    this.environment = options.environment ?? detectQuickLookSupport();
    this.exportUsdz = options.exportUsdz ?? exportParsedModelToUsdz;
    this.createObjectURL = options.createObjectURL ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectURL = options.revokeObjectURL ?? ((url) => URL.revokeObjectURL(url));
    this.schedule = options.schedule ?? ((fn) => { setTimeout(fn, 0); });

    this.state = {
      status: 'no-model',
      environment: this.environment,
      modelId: null,
      modelName: null,
      format: null,
      href: null,
      download: null,
      message: noModelMessage(this.environment),
      notes: [],
      errorDetail: null,
      canRetry: false,
      requiresRetapHint: false,
    };
  }

  getState(): QuickLookState {
    return this.state;
  }

  subscribe(listener: (state: QuickLookState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setModel(input: QuickLookModelInput | null): void {
    if (this.disposed) return;

    if (!input) {
      this.version++;
      this.revokeActiveUrl();
      this.current = null;
      this.emit({
        status: 'no-model',
        environment: this.environment,
        modelId: null,
        modelName: null,
        format: null,
        href: null,
        download: null,
        message: noModelMessage(this.environment),
        notes: [],
        errorDetail: null,
        canRetry: false,
        requiresRetapHint: false,
      });
      return;
    }

    const format = inferModelFormat(input.record.name, input.record.format);

    // If the same parsed geometry/scene stayed active (e.g. pending upload finished without server simplification),
    // preserve any already-generated USDZ blob URL instead of revoking or regenerating unnecessarily.
    if (this.current && this.current.parsed === input.parsed) {
      const wasWaiting = this.state.status === 'waiting-optimization';
      this.current = input;
      if (wasWaiting && !input.uploading) {
        if (input.parsed.triangles > MAX_USDZ_TRIANGLES) {
          this.emit({
            status: 'unsupported-model',
            environment: this.environment,
            modelId: input.record.id,
            modelName: input.record.name,
            format,
            href: null,
            download: null,
            message: `モデルが複雑すぎるためARデータを作成できません（上限 ${MAX_USDZ_TRIANGLES.toLocaleString('ja-JP')} 三角形）。簡略化したSTLでお試しください。`,
            notes: collectModelCaveats(input.parsed, format),
            errorDetail: null,
            canRetry: false,
            requiresRetapHint: false,
          });
          return;
        }
        this.startPreparation(++this.version, input, format, false);
        return;
      }
      this.emit({
        ...this.state,
        modelId: input.record.id,
        modelName: input.record.name,
        format,
        download: this.state.status === 'ready' ? sanitizeUsdzFilename(input.record.name) : this.state.download,
      });
      return;
    }

    // Switching to a different model (or swapping to a server-simplified display copy):
    // invalidate any in-flight export and immediately revoke any previous USDZ URL.
    const nextVersion = ++this.version;
    this.revokeActiveUrl();
    this.current = input;

    const caveats = collectModelCaveats(input.parsed, format);

    if (!this.environment.supported) {
      const status: 'open-in-safari' | 'unsupported-device' =
        this.environment.reason === 'open-in-safari' ? 'open-in-safari' : 'unsupported-device';
      const message =
        status === 'open-in-safari'
          ? 'このアプリ内ブラウザではAR Quick Lookを起動できません。URLをコピーしてSafariで開いてください。'
          : 'この端末のブラウザはApple AR Quick Look非対応です。iPhone / iPadのSafariで同じURLを開いて実寸AR表示してください。';
      this.emit({
        status,
        environment: this.environment,
        modelId: input.record.id,
        modelName: input.record.name,
        format,
        href: null,
        download: null,
        message,
        notes: caveats,
        errorDetail: null,
        canRetry: false,
        requiresRetapHint: false,
      });
      return;
    }

    if (input.parsed.triangles > MAX_USDZ_TRIANGLES) {
      if (input.uploading) {
        this.emit({
          status: 'waiting-optimization',
          environment: this.environment,
          modelId: input.record.id,
          modelName: input.record.name,
          format,
          href: null,
          download: null,
          message: '表示用の軽量化が終わると、実寸ARデータを自動で準備します…',
          notes: caveats,
          errorDetail: null,
          canRetry: false,
          requiresRetapHint: false,
        });
        return;
      }
      this.emit({
        status: 'unsupported-model',
        environment: this.environment,
        modelId: input.record.id,
        modelName: input.record.name,
        format,
        href: null,
        download: null,
        message: `モデルが複雑すぎるためARデータを作成できません（上限 ${MAX_USDZ_TRIANGLES.toLocaleString('ja-JP')} 三角形）。簡略化したSTLでお試しください。`,
        notes: caveats,
        errorDetail: null,
        canRetry: false,
        requiresRetapHint: false,
      });
      return;
    }

    this.startPreparation(nextVersion, input, format, false);
  }

  retry(): void {
    if (this.disposed || !this.environment.supported || !this.current) return;
    const format = inferModelFormat(this.current.record.name, this.current.record.format);
    if (this.current.parsed.triangles > MAX_USDZ_TRIANGLES) {
      this.setModel(this.current);
      return;
    }
    this.revokeActiveUrl();
    this.startPreparation(++this.version, this.current, format, true);
  }

  dispose(): void {
    this.disposed = true;
    this.version++;
    this.revokeActiveUrl();
    this.current = null;
    this.listeners.clear();
  }

  private startPreparation(
    version: number,
    input: QuickLookModelInput,
    format: ExportableModelFormat,
    fromManualRetry: boolean,
  ): void {
    this.emit({
      status: 'preparing',
      environment: this.environment,
      modelId: input.record.id,
      modelName: input.record.name,
      format,
      href: null,
      download: null,
      message: '実寸ARデータ（USDZ）をブラウザ内で準備しています…',
      notes: collectModelCaveats(input.parsed, format),
      errorDetail: null,
      canRetry: false,
      requiresRetapHint: false,
    });

    this.schedule(() => {
      if (this.disposed || version !== this.version) return;
      void this.runExport(version, input, format, fromManualRetry);
    });
  }

  private async runExport(
    version: number,
    input: QuickLookModelInput,
    format: ExportableModelFormat,
    fromManualRetry: boolean,
  ): Promise<void> {
    try {
      const result = await this.exportUsdz(input.parsed, {
        name: input.record.name,
        format,
      });
      if (this.disposed || version !== this.version) return;

      const blob = new Blob([result.bytes], { type: result.mimeType || USDZ_MIME_TYPE });
      const objectUrl = this.createObjectURL(blob);
      if (this.disposed || version !== this.version) {
        this.revokeObjectURL(objectUrl);
        return;
      }

      this.revokeActiveUrl();
      this.activeObjectUrl = objectUrl;

      this.emit({
        status: 'ready',
        environment: this.environment,
        modelId: input.record.id,
        modelName: input.record.name,
        format,
        href: buildQuickLookHref(objectUrl, { allowsContentScaling: false }),
        download: result.filename,
        message: fromManualRetry
          ? '実寸ARデータの準備ができました。ボタンをタップして起動してください。'
          : '実寸（1:1・拡大縮小固定）でAR表示できます。タップするとApple AR Quick Lookが開きます。',
        notes: result.notes,
        errorDetail: null,
        canRetry: false,
        requiresRetapHint: fromManualRetry,
      });
    } catch (error) {
      if (this.disposed || version !== this.version) return;
      const detail = error instanceof Error ? error.message : 'USDZデータの作成に失敗しました。';
      this.emit({
        status: 'error',
        environment: this.environment,
        modelId: input.record.id,
        modelName: input.record.name,
        format,
        href: null,
        download: null,
        message: 'ARデータの作成に失敗しました。再試行してください。',
        notes: collectModelCaveats(input.parsed, format),
        errorDetail: detail,
        canRetry: true,
        requiresRetapHint: false,
      });
    }
  }

  private revokeActiveUrl(): void {
    if (this.activeObjectUrl) {
      this.revokeObjectURL(this.activeObjectUrl);
      this.activeObjectUrl = null;
    }
  }

  private emit(next: QuickLookState): void {
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }
}
