import type { ModelRecord } from '../shared/models';
import {
  buildIosArModelURL,
  isSavedModelId,
  parseIosArLaunchURL,
  type IosArUrlTarget,
} from './app-url';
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

export type IosArModelSaveState = 'saved' | 'saving' | 'unsaved' | 'save-failed';

export type IosArShareStatus =
  | 'ready'
  | 'no-model'
  | 'saving'
  | 'unsaved'
  | 'save-failed'
  | 'target-error';

export interface IosArShareState {
  status: IosArShareStatus;
  url: string | null;
  qrEnabled: boolean;
  copyEnabled: boolean;
  message: string;
  hint: string;
  showQuestLink: boolean;
}

export interface IosArShareInput {
  environment: QuickLookEnvironment;
  activeModel: Pick<ModelRecord, 'id' | 'name'> | null;
  saveState: IosArModelSaveState;
  targetError?: string | null;
  currentHref?: string;
}

export function resolveIosArShareState(input: IosArShareInput): IosArShareState {
  const isInAppIos = input.environment.reason === 'open-in-safari';
  const showQuestLink = !input.environment.supported && !isInAppIos;

  if (input.targetError) {
    return {
      status: 'target-error',
      url: null,
      qrEnabled: false,
      copyEnabled: false,
      message: input.targetError,
      hint: '有効な保存済みモデルを選択すると、そのモデル専用のQRコードとURLが表示されます。',
      showQuestLink,
    };
  }

  if (!input.activeModel) {
    return {
      status: 'no-model',
      url: null,
      qrEnabled: false,
      copyEnabled: false,
      message: '保存済みのモデルを選択すると、そのモデル専用のiPhone / iPad AR用QRコードとURLが表示されます。',
      hint: 'モデルを追加してライブラリへ保存してから選択してください。',
      showQuestLink,
    };
  }

  if (input.saveState === 'saving') {
    return {
      status: 'saving',
      url: null,
      qrEnabled: false,
      copyEnabled: false,
      message: 'モデルをライブラリへ保存しています。保存が完了するとQRコードとURLが有効になります。',
      hint: '保存完了まで少しお待ちください。',
      showQuestLink,
    };
  }

  if (input.saveState === 'save-failed') {
    return {
      status: 'save-failed',
      url: null,
      qrEnabled: false,
      copyEnabled: false,
      message: 'モデルの保存に失敗したため、QRコードは無効です。モデルを保存し直してからiPhone / iPadで開いてください。',
      hint: '未保存のモデルはiPhone / iPadから読み込めません。通信状態を確認して保存してください。',
      showQuestLink,
    };
  }

  if (input.saveState === 'unsaved' || !isSavedModelId(input.activeModel.id)) {
    return {
      status: 'unsaved',
      url: null,
      qrEnabled: false,
      copyEnabled: false,
      message: 'このモデルは未保存のため、QRコードは無効です。ライブラリへ保存してからiPhone / iPadで開いてください。',
      hint: '保存済みのモデルのみ専用QRコードとURLを作成できます。',
      showQuestLink,
    };
  }

  const url = buildIosArModelURL(input.activeModel.id, input.currentHref);
  if (!url) {
    return {
      status: 'unsaved',
      url: null,
      qrEnabled: false,
      copyEnabled: false,
      message: 'このモデルは未保存のため、QRコードは無効です。ライブラリへ保存してからiPhone / iPadで開いてください。',
      hint: '保存済みのモデルのみ専用QRコードとURLを作成できます。',
      showQuestLink,
    };
  }

  return {
    status: 'ready',
    url,
    qrEnabled: !isInAppIos,
    copyEnabled: true,
    message: isInAppIos
      ? 'アプリ内ブラウザ（LINE・X・Instagram等）ではAR Quick Lookが起動できない場合があります。専用URLをコピーしてSafariで開いてください。'
      : 'iPhone / iPadのカメラでQRコードを読み取るかURLを開くと、このモデル専用のAR準備画面が表示されます。',
    hint: isInAppIos
      ? 'URLをコピーしてSafariのアドレスバーに貼り付けて開いてください'
      : 'iPhone / iPadのSafariで開いたあと、画面のボタンをタップしてApple AR Quick Lookを起動してください',
    showQuestLink,
  };
}

export type DeepLinkPhase =
  | 'inactive'
  | 'loading-library'
  | 'loading-model'
  | 'ready'
  | 'invalid-id'
  | 'not-found'
  | 'deleted'
  | 'load-error';

export interface DeepLinkState {
  phase: DeepLinkPhase;
  targetModelId: string | null;
  selectedModel: ModelRecord | null;
  errorMessage: string | null;
  shouldOpenDialog: boolean;
  blockAutoSelect: boolean;
}

export class IosArDeepLinkSession {
  private state: DeepLinkState;
  private everFound = false;

  constructor(initialUrl: string) {
    const parsed: IosArUrlTarget = parseIosArLaunchURL(initialUrl);
    if (!parsed.requested) {
      this.state = {
        phase: 'inactive',
        targetModelId: null,
        selectedModel: null,
        errorMessage: null,
        shouldOpenDialog: false,
        blockAutoSelect: false,
      };
    } else if (parsed.invalidReason || !parsed.modelId) {
      this.state = {
        phase: 'invalid-id',
        targetModelId: null,
        selectedModel: null,
        errorMessage: '指定されたモデルIDが無効です。別のモデルは表示しません。PC側で保存済みモデルのQRコードを表示し直してください。',
        shouldOpenDialog: true,
        blockAutoSelect: true,
      };
    } else {
      this.state = {
        phase: 'loading-library',
        targetModelId: parsed.modelId,
        selectedModel: null,
        errorMessage: null,
        shouldOpenDialog: true,
        blockAutoSelect: true,
      };
    }
  }

  getState(): DeepLinkState {
    return this.state;
  }

  onLibraryLoaded(models: ModelRecord[]): DeepLinkState {
    if (this.state.phase === 'inactive' || this.state.phase === 'invalid-id') {
      return this.state;
    }
    const targetId = this.state.targetModelId;
    const match = targetId ? models.find((model) => model.id === targetId) ?? null : null;

    if (match) {
      this.everFound = true;
      if (this.state.phase === 'ready' && this.state.selectedModel?.id === match.id) {
        this.state = { ...this.state, selectedModel: match };
        return this.state;
      }
      this.state = {
        phase: 'loading-model',
        targetModelId: targetId,
        selectedModel: match,
        errorMessage: null,
        shouldOpenDialog: this.state.shouldOpenDialog || this.state.phase !== 'ready',
        blockAutoSelect: true,
      };
      return this.state;
    }

    const wasDeleted = this.everFound;
    this.state = {
      phase: wasDeleted ? 'deleted' : 'not-found',
      targetModelId: targetId,
      selectedModel: null,
      errorMessage: wasDeleted
        ? '指定されたモデルはライブラリから削除されました。別のモデルは表示しません。'
        : '指定されたモデルは削除されたか、ライブラリに見つかりません。別のモデルは表示しません。',
      shouldOpenDialog: true,
      blockAutoSelect: true,
    };
    return this.state;
  }

  onLibraryError(detail?: string): DeepLinkState {
    if (this.state.phase === 'inactive' || this.state.phase === 'invalid-id') {
      return this.state;
    }
    if (this.state.phase === 'loading-library' || this.state.phase === 'load-error') {
      this.state = {
        ...this.state,
        phase: 'load-error',
        selectedModel: null,
        errorMessage: detail
          ? `ライブラリを取得できませんでした（${detail}）。通信状態を確認して再読み込みしてください。`
          : 'ライブラリを取得できませんでした。通信状態を確認して再読み込みしてください。',
        shouldOpenDialog: true,
        blockAutoSelect: true,
      };
    }
    return this.state;
  }

  onModelDisplayed(record: ModelRecord): DeepLinkState {
    if (this.state.targetModelId && record.id === this.state.targetModelId) {
      this.everFound = true;
      this.state = {
        ...this.state,
        phase: 'ready',
        selectedModel: record,
        errorMessage: null,
        blockAutoSelect: true,
      };
    }
    return this.state;
  }

  onModelLoadFailed(modelId: string, detail?: string): DeepLinkState {
    if (this.state.targetModelId && modelId === this.state.targetModelId) {
      this.state = {
        ...this.state,
        phase: 'load-error',
        selectedModel: null,
        errorMessage: detail || '指定されたモデルを読み込めませんでした。削除された可能性があります。',
        shouldOpenDialog: true,
        blockAutoSelect: true,
      };
    }
    return this.state;
  }

  onUserManualSelection(): DeepLinkState {
    this.everFound = false;
    this.state = {
      phase: 'inactive',
      targetModelId: null,
      selectedModel: null,
      errorMessage: null,
      shouldOpenDialog: false,
      blockAutoSelect: false,
    };
    return this.state;
  }

  dismissDialog(): DeepLinkState {
    if (this.state.shouldOpenDialog) {
      this.state = { ...this.state, shouldOpenDialog: false };
    }
    return this.state;
  }
}

export async function copyTextToClipboard(
  text: string | null,
  clipboard: { writeText: (value: string) => Promise<void> } | undefined =
    typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
): Promise<boolean> {
  if (!text || !clipboard || typeof clipboard.writeText !== 'function') return false;
  await clipboard.writeText(text);
  return true;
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
