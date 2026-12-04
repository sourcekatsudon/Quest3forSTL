import {
  AmbientLight, Box3, BufferGeometry, CanvasTexture, CircleGeometry, Color,
  DirectionalLight, Float32BufferAttribute, Group, HemisphereLight, LineBasicMaterial,
  LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera,
  Scene, SRGBColorSpace, Vector3, WebGLRenderer, ACESFilmicToneMapping,
} from '@iwsdk/core';
import QRCode from 'qrcode';
import { ModelLibrary, type ModelRecord } from './library';
import { loadSTL, loadGLB, cloneModelScene, disposeParsed, disposeModelScene, type ParsedModel } from './model';
import { ModelPlayback } from './playback';
import { PhotoGallery } from './photos';
import { APP_URL, getShareURL, isSavedModelId } from './app-url';
import './styles.css';
import type { AssemblyData } from '../shared/models';
import { createAssembly, createSceneAssembly, disposeAssembly, applyExplosion, assemblyRadius, type ExplodedPart } from './assembly';
import {
  IOSQuickLookController,
  IosArDeepLinkSession,
  QUICKLOOK_IMAGE_SRC,
  copyTextToClipboard,
  resolveIosArShareState,
  type IosArModelSaveState,
  type QuickLookControllerOptions,
  type QuickLookState,
} from './ios-ar';

const cubeIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3"><path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5"/></svg>`;
const plusIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 5v14M5 12h14"/></svg>`;
const headsetIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 8c1-2 15-2 16 0l1 8c0 3-5 3-7 0h-4c-2 3-7 3-7 0zM7 11h2m6 0h2"/></svg>`;
const phoneArIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="6.5" y="2.5" width="11" height="19" rx="2.2"/><path d="M10.5 18.2h3"/><path d="m12 7.5 3.2 1.8v3.4L12 14.5l-3.2-1.8V9.3z"/><path d="M8.8 9.3 12 11.1l3.2-1.8M12 11.1v3.4"/></svg>`;
const arrowIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5 12h14m-6-6 6 6-6 6"/></svg>`;
const formatSize = (size: number) => size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)').matches : false;

export class DesktopApp {
  readonly library = new ModelLibrary();
  onXRRequest?: () => void;
  onModelSelected?: (record: ModelRecord, parsed: ParsedModel) => void;
  onLibraryChanged?: (models: ModelRecord[]) => void;
  onLibraryStatus?: (status:'loading'|'ready'|'error',message?:string)=>void;
  private gallery: PhotoGallery;
  private host: HTMLElement;
  private viewport: HTMLElement;
  private canvasHost: HTMLElement;
  private list: HTMLElement;
  private fileInput: HTMLInputElement;
  private status: HTMLElement;
  private toast: HTMLElement;
  private dialog: HTMLDialogElement;
  private iosArDialog: HTMLDialogElement;
  private iosAr: IOSQuickLookController;
  private arDeepLink: IosArDeepLinkSession;
  private iosArLink: HTMLAnchorElement;
  private iosArButton: HTMLButtonElement;
  private iosArStatus: HTMLElement;
  private unsubscribeIosAr: (() => void) | null = null;
  private currentIosArShareUrl: string | null = null;
  private lastIosArQrUrl: string | null = null;
  private failedPendingIds = new Set<string>();
  private readonly initialUrlOverride?: string;
  private readonly renderQrCode: (canvas: HTMLCanvasElement, text: string) => Promise<void> | void;
  private deleteDialog: HTMLDialogElement;
  private deleteTarget: ModelRecord | null = null;
  private renderer: WebGLRenderer | null = null;
  private scene = new Scene();
  private camera = new PerspectiveCamera(36, 1, 0.0001, 10000);
  private group = new Group();
  private model: Mesh | Group | null = null;
  private playback: ModelPlayback | null = null;
  private assemblyParts: ExplodedPart[] = [];
  private explosion = 0;
  private lines: LineSegments | null = null;
  private shadow: Mesh | null = null;
  private material = new MeshStandardMaterial({ color: 0xb8bfc1, metalness: 0.08, roughness: 0.47 });
  private active: ModelRecord | null = null;
  private parsed: ParsedModel | null = null;
  private cache = new Map<string, ParsedModel>();
  private pending: ModelRecord[] = [];
  private temp = new Vector3();
  private dimensionPoints: Vector3[] = [];
  private labels: HTMLElement[] = [];
  private target = new Vector3();
  private radius = 1;
  private initialRadius = 1;
  private theta = Math.PI / 4;
  private phi = 1.15;
  private lastInput = 0;
  private pointer = { id: -1, x: 0, y: 0, button: 0 };
  private pointers = new Map<number, { x: number; y: number }>();
  private pinchDistance = 0;
  private previousTime = 0;
  private requestId = 0;
  private selectionVersion = 0;
  private dragDepth = 0;
  private toastTimer = 0;
  private pollTimer = 0;
  private nextRefresh=0;
  private refreshOnReturn=()=>{if(!document.hidden&&!this.uploading&&!this.deleting.size)void this.refresh().catch(()=>this.setStorageOffline());};
  private resizeObserver: ResizeObserver;
  private immersive = false;
  private xrAvailable = false;
  private uploading = 0;
  private deleting = new Set<string>();
  private connected = false;
  private disposed = false;

  constructor(
    root: HTMLElement,
    options?: {
      iosAr?: QuickLookControllerOptions;
      initialUrl?: string;
      renderQrCode?: (canvas: HTMLCanvasElement, text: string) => Promise<void> | void;
    },
  ) {
    this.initialUrlOverride = options?.initialUrl;
    this.renderQrCode = options?.renderQrCode ?? ((canvas, text) =>
      QRCode.toCanvas(canvas, text, { width: 128, margin: 1, color: { dark: '#273638', light: '#ffffff' } }));
    this.arDeepLink = new IosArDeepLinkSession(this.currentHref());
    this.host = document.createElement('div');
    this.host.className = 'stl-app';
    this.host.innerHTML = `
      <header class="app-header"><a class="brand" href="./" aria-label="Quest3でSTLファイルを立体で見るアプリ ホーム"><span class="brand-mark">${cubeIcon}</span><span>Quest3でSTLファイルを立体で見るアプリ</span></a><div class="header-tools"><button class="photos-button" type="button">写真</button></div></header>
      <main class="workspace"><section class="viewport" aria-label="3Dモデルのプレビュー"><div class="viewport-eyebrow"><span class="live-dot"></span> YOUR OBJECT, IN PERSPECTIVE</div><div class="canvas-host"></div><div class="empty-state"><div class="empty-symbol">${cubeIcon}<span class="symbol-orbit"></span></div><p class="empty-kicker">アイデアに、かたちを。</p><h1>STL・STEP・GLBファイルを<br class="mobile-break">ここに置いてください</h1><p class="empty-description">あなたのモデルを、美しく。実寸で。目の前に。</p><button class="choose-button" type="button">${plusIcon}<span>またはファイルを選ぶ</span></button><span class="file-note">.stl / .step / .stp / .glb · 最大50 MB · 寸法はmm表示</span></div><div class="dimension-labels" aria-hidden="true"><span></span><span></span><span></span></div><div class="model-caption" hidden><div><span class="model-caption-label">現在のモデル</span><h1 class="model-title"></h1></div><div class="caption-tools"><button class="explode-button" type="button" aria-expanded="false" aria-controls="explode-controls" disabled title="部品構成のあるSTEPで利用できます">爆発図</button><button class="fit-button" type="button" title="表示を元に戻す" aria-label="表示を元に戻す"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 8h8v8H8z"/></svg></button></div></div><div id="explode-controls" class="explode-controls" hidden><div class="explode-heading"><label for="explode-range">部品の分離量</label><span class="part-count"></span><output for="explode-range">0%</output></div><input id="explode-range" class="explode-range" type="range" min="0" max="100" step="1" value="0" aria-label="部品の分離量"><p>0%で元の組立位置に戻ります</p></div><div class="viewer-footer"><span class="viewer-mode"><span class="live-dot"></span><span class="mode-text">STL VIEWER</span></span><span class="mouse-hints" hidden>ドラッグで回転<span>·</span>スクロールで拡大<span>·</span>右ドラッグで移動</span><span class="unit-note">1 unit = 1 mm</span></div><div class="quest-access-guide" hidden><p>Questのブラウザで</p><a href="${APP_URL}" target="_blank" rel="noopener">${APP_URL}</a><p>にアクセスしてください</p></div><div class="viewer-actions"><button class="xr-entry browser-view-button" type="button"><span>ブラウザで表示</span></button><button class="quest-button quest-primary" type="button">${headsetIcon}<span>Questで開く</span>${arrowIcon}</button><a class="ios-ar-action ios-ar-link" rel="ar" hidden><img class="ios-ar-quicklook-img" src="${QUICKLOOK_IMAGE_SRC}" alt="" width="1" height="1" aria-hidden="true">${phoneArIcon}<span class="ios-ar-label">iPhone / iPadでAR表示</span></a><button class="ios-ar-action ios-ar-button" type="button">${phoneArIcon}<span class="ios-ar-label">iPhone / iPadでAR表示</span></button><p class="ios-ar-status" role="status" aria-live="polite" hidden></p></div><div class="drop-overlay"><div>${plusIcon}<strong>ここにドロップ</strong><span>モデルの新しい居場所へ。</span></div></div></section>
      <aside class="library-panel" aria-label="モデルライブラリ"><div class="library-heading"><div><span class="section-kicker">YOUR COLLECTION</span><h2>ライブラリ <span class="model-count">00</span></h2></div><button class="add-button" type="button" aria-label="STL・STEP・GLBファイルを追加">${plusIcon}</button></div><div class="storage-line"><span class="storage-dot"></span><span class="storage-text">ライブラリに接続中</span></div><div class="model-list"></div><div class="library-bottom"><span class="save-status" role="status" aria-live="polite">モデルを置くだけで、自動保存。</span><p>PCから、あなたの空間へ。</p><span class="library-bottom-mark">Quest3でSTLファイルを立体で見るアプリ <span>↗</span></span></div></aside></main>
      <input class="file-input" type="file" accept=".stl,.step,.stp,.glb" multiple hidden><div class="toast" role="status" aria-live="polite"></div>
      <dialog class="share-dialog"><button class="close-dialog" type="button" aria-label="閉じる">×</button><div class="dialog-icon">${headsetIcon}</div><span class="section-kicker">FROM SCREEN TO SPACE</span><h2>あなたのモデルを、空間へ。</h2><p>Questブラウザで同じライブラリを開いて、<br>目の前に実寸のモデルを。</p><a class="web-launch" target="_blank" rel="noopener">Questに送る ${arrowIcon}</a><div class="share-divider"><span>または同じURLで開く</span></div><div class="qr-row"><canvas class="qr-code" width="128" height="128" aria-label="このサイトのURLのQRコード"></canvas><div><p class="share-url"></p><button class="copy-button" type="button">URLをコピー <span>↗</span></button><small>スマートフォンなどで読み取れます</small></div></div><p class="share-note">Quest上では「ブラウザで表示」を押してください。</p></dialog>
      <dialog class="ios-ar-dialog" aria-label="iPhone / iPadで実寸AR表示"><button class="ios-ar-close" type="button" aria-label="閉じる">×</button><div class="ios-ar-dialog-icon">${phoneArIcon}</div><span class="section-kicker">APPLE AR QUICK LOOK</span><h2>iPhone / iPadで実寸AR表示</h2><p class="ios-ar-dialog-status" role="status" aria-live="polite"></p><p class="ios-ar-dialog-model" hidden></p><p class="ios-ar-dialog-error" hidden></p><ul class="ios-ar-dialog-notes" hidden></ul><a class="ios-ar-dialog-launch" rel="ar" hidden><img class="ios-ar-quicklook-img" src="${QUICKLOOK_IMAGE_SRC}" alt="" width="1" height="1" aria-hidden="true">${phoneArIcon}<span>実寸ARを起動する</span>${arrowIcon}</a><button class="ios-ar-retry" type="button" hidden>ARデータを再作成する</button><div class="ios-ar-share-box" hidden><div class="share-divider"><span>このモデルのAR画面をiPhone / iPadで開く</span></div><div class="ios-ar-qr-row"><canvas class="ios-ar-qr" width="128" height="128" aria-label="選択中モデルのiPhone / iPad AR用QRコード"></canvas><div class="ios-ar-qr-disabled" hidden>QR無効</div><div><p class="ios-ar-url"></p><button class="ios-ar-copy" type="button">URLをコピー <span>↗</span></button><small class="ios-ar-qr-hint">iPhone / iPadのカメラで読み取り、Safariで開いてください</small></div></div><p class="ios-ar-share-note"></p><button class="ios-ar-open-quest" type="button">Questの共有案内を見る <span>↗</span></button></div><p class="ios-ar-footnote">アプリのインストール不要。端末内でUSDZ変換し、外部へ送信しません。</p></dialog>`;
    root.append(this.host);
    this.gallery = new PhotoGallery(this.host);
    this.host.querySelector('.photos-button')!.addEventListener('click', () => this.gallery.open());
    this.viewport = this.host.querySelector('.viewport')!;
    this.canvasHost = this.host.querySelector('.canvas-host')!;
    this.list = this.host.querySelector('.model-list')!;
    this.fileInput = this.host.querySelector('.file-input')!;
    this.status = this.host.querySelector('.save-status')!;
    this.toast = this.host.querySelector('.toast')!;
    this.dialog = this.host.querySelector('.share-dialog')!;
    this.iosArDialog = this.host.querySelector('.ios-ar-dialog')!;
    this.iosArLink = this.host.querySelector('.ios-ar-link')!;
    this.iosArButton = this.host.querySelector('.ios-ar-button')!;
    this.iosArStatus = this.host.querySelector('.ios-ar-status')!;
    this.iosAr = new IOSQuickLookController(options?.iosAr);
    this.deleteDialog = document.createElement('dialog'); this.deleteDialog.className = 'delete-dialog'; this.deleteDialog.setAttribute('aria-label', 'モデルの削除確認');
    this.deleteDialog.innerHTML = '<h2>モデルを削除しますか？</h2><p class="delete-model-name"></p><p class="delete-note">原本と関連ファイルも削除します。ほかの端末の共通ライブラリからも消えます。この操作は元に戻せません。</p><div class="delete-actions"><button type="button" class="delete-cancel">キャンセル</button><button type="button" class="delete-confirm">削除</button></div>';
    this.host.append(this.deleteDialog);
    this.deleteDialog.querySelector('.delete-cancel')!.addEventListener('click', () => this.deleteDialog.close());
    this.deleteDialog.querySelector('.delete-confirm')!.addEventListener('click', () => { const target = this.deleteTarget; this.deleteDialog.close(); if (target) void this.performRemove(target); });
    this.deleteDialog.addEventListener('close', () => { this.deleteTarget = null; });
    this.deleteDialog.addEventListener('click', event => { if (event.target === this.deleteDialog) this.deleteDialog.close(); });
    this.labels = Array.from(this.host.querySelectorAll('.dimension-labels span'));
    this.host.querySelectorAll('.choose-button,.add-button').forEach((button) => button.addEventListener('click', () => this.fileInput.click()));
    this.fileInput.addEventListener('change', () => { const files = Array.from(this.fileInput.files ?? []); this.fileInput.value = ''; void this.openFiles(files); });
    this.host.querySelector('.quest-button')!.addEventListener('click', () => this.openShare());
    this.iosArButton.addEventListener('click', () => this.openIosArDialog());
    this.iosArDialog.querySelector('.ios-ar-close')!.addEventListener('click', () => this.iosArDialog.close());
    this.iosArDialog.addEventListener('close', () => { this.arDeepLink.dismissDialog(); });
    this.iosArDialog.addEventListener('click', (event) => { if (event.target === this.iosArDialog) this.iosArDialog.close(); });
    this.iosArDialog.querySelector('.ios-ar-retry')!.addEventListener('click', () => this.iosAr.retry());
    this.iosArDialog.querySelector('.ios-ar-copy')!.addEventListener('click', () => void this.copyURL(this.currentIosArShareUrl, this.iosArDialog.querySelector('.ios-ar-copy')!));
    this.iosArDialog.querySelector('.ios-ar-open-quest')!.addEventListener('click', () => { this.iosArDialog.close(); this.openShare(); });
    this.unsubscribeIosAr = this.iosAr.subscribe((state) => this.renderIosAr(state));
    this.host.querySelector('.xr-entry')!.addEventListener('click', () => {
      if (this.xrAvailable) this.onXRRequest?.();
      else { this.fitCamera(); this.renderer?.domElement.focus(); }
    });
    this.host.querySelector('.fit-button')!.addEventListener('click', () => this.fitCamera());
    this.host.querySelector('.explode-button')!.addEventListener('click', () => {
      const panel=this.host.querySelector('.explode-controls') as HTMLElement;
      const open=panel.hidden;panel.hidden=!open;
      this.host.classList.toggle('explosion-open',open);
      this.host.querySelector('.explode-button')!.setAttribute('aria-expanded',String(open));
      if(!open)this.setExplosion(0);
      this.resize();this.fitCamera();
    });
    this.host.querySelector('.explode-range')!.addEventListener('input',event=>this.setExplosion(Number((event.target as HTMLInputElement).value)/100));
    this.host.querySelector('.close-dialog')!.addEventListener('click', () => this.dialog.close());
    this.dialog.addEventListener('click', (event) => { if (event.target === this.dialog) this.dialog.close(); });
    this.host.querySelector('.copy-button')!.addEventListener('click', () => void this.copyURL(getShareURL(this.currentHref()), this.dialog.querySelector('.copy-button')!));
    this.host.addEventListener('dragenter', (event) => { event.preventDefault(); if (event.dataTransfer?.types.includes('Files')) { this.dragDepth++; this.viewport.classList.add('drag-over'); } });
    this.host.addEventListener('dragover', (event) => { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; });
    this.host.addEventListener('dragleave', (event) => { event.preventDefault(); if (--this.dragDepth <= 0) { this.dragDepth = 0; this.viewport.classList.remove('drag-over'); } });
    this.host.addEventListener('drop', (event) => { event.preventDefault(); this.dragDepth = 0; this.viewport.classList.remove('drag-over'); void this.openFiles(Array.from(event.dataTransfer?.files ?? [])); });
    this.library.addEventListener('change', () => { this.connected = true; this.reconcileLibrary(); this.renderLibrary(); this.onLibraryChanged?.(this.library.models); });
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.viewport);
    this.resizeObserver.observe(this.canvasHost);
    this.initRenderer();
    this.renderLibrary();
    this.syncIosArView();
    void this.refresh().catch(() => { this.setStorageOffline(); });
    this.pollTimer = window.setInterval(() => { if ((!document.hidden || this.immersive) && Date.now()>=this.nextRefresh && !this.uploading && !this.deleting.size) void this.refresh().catch(() => this.setStorageOffline()); }, 12_000);
    document.addEventListener('visibilitychange',this.refreshOnReturn);window.addEventListener('focus',this.refreshOnReturn);
  }

  get current(): { record: ModelRecord; parsed: ParsedModel } | null { return this.active && this.parsed ? { record: this.active, parsed: this.parsed } : null; }

  async refresh(): Promise<void> {
    this.onLibraryStatus?.('loading');
    try{
    const wasEmpty = !this.active;
    const previous = this.library.models[0]?.id;
    await this.library.refresh();
    this.nextRefresh=0;this.onLibraryStatus?.('ready');
    const deepLink = this.arDeepLink.onLibraryLoaded(this.library.models);
    if (deepLink.blockAutoSelect) {
      if (deepLink.phase === 'loading-model' && deepLink.selectedModel) {
        this.syncIosArView();
        await this.show(deepLink.selectedModel, { fromDeepLink: true });
      } else if (deepLink.phase === 'not-found' || deepLink.phase === 'deleted' || deepLink.phase === 'invalid-id') {
        if (this.active) this.clearModel();
        this.syncIosArView();
      }
    } else if ((wasEmpty || (this.immersive && previous !== this.library.models[0]?.id)) && this.library.models[0]) {
      await this.show(this.library.models[0]);
    }
    }catch(error){
      this.nextRefresh=Date.now()+60_000;
      const message = error instanceof Error ? error.message : 'ライブラリを更新できませんでした';
      this.onLibraryStatus?.('error', message);
      if (this.arDeepLink.getState().blockAutoSelect) {
        this.arDeepLink.onLibraryError(message);
        this.syncIosArView();
      }
      throw error;
    }
  }

  setXRAvailable(available: boolean): void { this.xrAvailable = available; this.host.classList.toggle('xr-available', available); }
  setImmersive(active: boolean): void { this.immersive = active; this.host.classList.toggle('immersive', active);if(active)void this.refresh().catch(()=>this.setStorageOffline()); }
  notify(message: string): void { this.toast.textContent = message; this.toast.classList.add('visible'); clearTimeout(this.toastTimer); this.toastTimer = window.setTimeout(() => this.toast.classList.remove('visible'), 5000); }

  async show(record: ModelRecord, options?: { fromDeepLink?: boolean }): Promise<void> {
    const version = ++this.selectionVersion;
    try {
      let parsed = this.cache.get(record.id);
      if (!parsed) {
        this.status.textContent = 'モデルを読み込み中…';
        const response = await fetch(record.modelUrl);
        if (!response.ok) throw new Error('モデルを読み込めませんでした。接続を確認してください。');
        parsed = await (record.format==='glb'?loadGLB:loadSTL)(await response.arrayBuffer());
        parsed.dimensions = record.dimensions;
        if(record.assemblyUrl){
          const assemblyResponse=await fetch(record.assemblyUrl);
          if(!assemblyResponse.ok){disposeParsed(parsed);throw new Error('部品構成を読み込めませんでした。再度選択してください。');}
          const assembly=await assemblyResponse.json() as AssemblyData;
          let end=0;
          if(assembly.version!==1||!Array.isArray(assembly.parts)||!assembly.parts.length||assembly.parts.length>1000)throw new Error('部品構成が壊れています。');
          for(const part of assembly.parts){
            if(!Number.isSafeInteger(part.start)||!Number.isSafeInteger(part.count)||part.start!==end||part.count<=0)throw new Error('部品の範囲が壊れています。');
            end+=part.count;
          }
          if(end!==parsed.triangles)throw new Error('部品構成と表示モデルが一致しません。');
          parsed.parts=assembly.parts;
        }
        if (this.disposed) { disposeParsed(parsed); return; }
        if (!record.id.startsWith('pending-') && !this.library.models.some(model => model.id === record.id)) { disposeParsed(parsed); return; }
        this.cache.set(record.id, parsed);
      }
      if (version !== this.selectionVersion) return;
      if (options?.fromDeepLink) this.arDeepLink.onModelDisplayed(record);
      this.display(record, parsed);
      if (options?.fromDeepLink) this.syncIosArView();
      this.status.textContent = this.uploading ? '保存中… プレビューは操作できます' : record.id.startsWith('pending-') ? '未保存 · モデルはプレビューのみ' : 'すべてのモデルを保存済み';
    } catch (error) {
      if (version === this.selectionVersion) {
        const message = error instanceof Error ? error.message : 'モデルを読み込めませんでした。';
        if (options?.fromDeepLink) {
          if (this.active) this.clearModel();
          this.arDeepLink.onModelLoadFailed(record.id, message);
          this.syncIosArView();
        }
        this.notify(message);
      }
    }
  }

  private initRenderer(): void {
    try {
      this.renderer = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
      this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
      this.renderer.outputColorSpace = SRGBColorSpace;
      this.renderer.toneMapping = ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.3;
      this.renderer.domElement.setAttribute('aria-label', 'STLモデル。ドラッグで回転、スクロールで拡大、右ドラッグで移動');
      this.renderer.domElement.tabIndex = 0;
      this.canvasHost.append(this.renderer.domElement);
      this.scene.add(new HemisphereLight(0xffffff, 0x868f96, 3.1), new AmbientLight(0xffffff, 0.25));
      const key = new DirectionalLight(0xffffff, 3.4); key.position.set(4, 7, 5);
      const rim = new DirectionalLight(0xdceef4, 2.2); rim.position.set(-4, 2, -3);
      this.scene.add(key, rim, this.group);
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 128;
      const context = canvas.getContext('2d')!;
      const gradient = context.createRadialGradient(64, 64, 0, 64, 64, 64); gradient.addColorStop(0, 'rgba(46,57,62,.2)'); gradient.addColorStop(.45, 'rgba(46,57,62,.1)'); gradient.addColorStop(1, 'rgba(46,57,62,0)'); context.fillStyle = gradient; context.fillRect(0, 0, 128, 128);
      const texture = new CanvasTexture(canvas);
      this.shadow = new Mesh(new CircleGeometry(1, 64), new MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }));
      this.shadow.rotation.x = -Math.PI / 2; this.shadow.visible = false; this.scene.add(this.shadow);
      this.bindPointer(this.renderer.domElement);
      this.resize(); this.frame(0);
    } catch { this.notify('3D表示を開始できませんでした。WebGL対応のブラウザで開いてください。'); }
  }

  private bindPointer(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    canvas.addEventListener('pointerdown', (event) => {
      canvas.setPointerCapture(event.pointerId); this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY }); this.lastInput = performance.now();
      this.pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, button: event.button };
      if (this.pointers.size === 2) this.pinchDistance = this.pointerDistance();
      canvas.classList.add('is-dragging');
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!this.pointers.has(event.pointerId)) return;
      this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      this.lastInput = performance.now();
      if (this.pointers.size === 2) {
        const distance = this.pointerDistance();
        if (distance > 0 && this.pinchDistance > 0) this.radius = Math.max(this.initialRadius * .08, Math.min(this.initialRadius * 10, this.radius * this.pinchDistance / distance));
        this.pinchDistance = distance;
      } else {
        const dx = event.clientX - this.pointer.x, dy = event.clientY - this.pointer.y;
        if (this.pointer.button === 2 || event.shiftKey) {
          const speed = this.radius * .0015;
          this.target.x -= Math.cos(this.theta) * dx * speed; this.target.z += Math.sin(this.theta) * dx * speed; this.target.y += dy * speed;
        } else { this.theta -= dx * .006; this.phi = Math.max(.12, Math.min(Math.PI - .12, this.phi - dy * .006)); }
      }
      this.pointer.x = event.clientX; this.pointer.y = event.clientY;
    });
    const release = (event: PointerEvent) => { this.pointers.delete(event.pointerId); this.lastInput = performance.now(); canvas.classList.remove('is-dragging'); const remaining = this.pointers.entries().next().value as [number, { x: number; y: number }] | undefined; if (remaining) this.pointer = { id: remaining[0], ...remaining[1], button: 0 }; };
    canvas.addEventListener('pointerup', release); canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('wheel', (event) => { event.preventDefault(); this.radius = Math.max(this.initialRadius * .08, Math.min(this.initialRadius * 10, this.radius * Math.exp(event.deltaY * .001))); this.lastInput = performance.now(); }, { passive: false });
    canvas.addEventListener('keydown', (event) => {
      if (!this.model) return;
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '=', '-', 'Home'].includes(event.key)) event.preventDefault();
      if (event.key === 'ArrowLeft') this.theta -= .12;
      if (event.key === 'ArrowRight') this.theta += .12;
      if (event.key === 'ArrowUp') this.phi = Math.max(.12, this.phi - .1);
      if (event.key === 'ArrowDown') this.phi = Math.min(Math.PI - .12, this.phi + .1);
      if (event.key === '+' || event.key === '=') this.radius = Math.max(this.initialRadius * .08, this.radius * .9);
      if (event.key === '-') this.radius = Math.min(this.initialRadius * 10, this.radius * 1.1);
      if (event.key === 'Home') this.fitCamera();
      this.lastInput = performance.now();
    });
  }

  private pointerDistance(): number { const points = Array.from(this.pointers.values()); return Math.hypot(points[0]!.x - points[1]!.x, points[0]!.y - points[1]!.y); }

  private display(record: ModelRecord, parsed: ParsedModel): void {
    this.active = record;
    const previousParsed=this.parsed;this.parsed = parsed;
    this.playback?.dispose();this.playback=null;
    if (this.model) {this.group.remove(this.model);if(previousParsed?.scene)disposeModelScene(this.model);}
    disposeAssembly(this.assemblyParts);
    this.assemblyParts=[];this.explosion=0;
    if(parsed.scene){
      this.model=cloneModelScene(parsed.scene);this.assemblyParts=createSceneAssembly(this.model);
    }else if(parsed.parts && parsed.parts.length>1){
      const assembly=createAssembly(parsed,this.material);this.model=assembly.group;this.assemblyParts=assembly.parts;
    }else this.model = new Mesh(parsed.geometry, this.material);
    this.model.name = 'DesktopModel'; this.group.add(this.model);
    if(parsed.animations?.length)this.playback=new ModelPlayback(this.model);
    const explodeButton=this.host.querySelector('.explode-button') as HTMLButtonElement;
    explodeButton.disabled=this.assemblyParts.length<2;
    explodeButton.title=explodeButton.disabled?(this.model.userData.explosionReason??'部品構成のあるSTEP・GLBで利用できます'):'部品を離して表示する';
    explodeButton.setAttribute('aria-expanded','false');
    (this.host.querySelector('.explode-controls') as HTMLElement).hidden=true;
    this.host.classList.remove('explosion-open');
    (this.host.querySelector('.explode-range') as HTMLInputElement).value='0';
    this.host.querySelector('.explode-controls output')!.textContent='0%';
    this.host.querySelector('.part-count')!.textContent=`${this.assemblyParts.length} 部品`;
    this.group.rotation.set(0, 0, 0);
    this.buildDimensions(parsed);
    this.host.querySelector('.dimension-labels')!.classList.remove('is-exploded');
    this.host.classList.add('has-model');
    (this.host.querySelector('.quest-access-guide') as HTMLElement).hidden = false;
    this.resize(); this.fitCamera();
    (this.host.querySelector('.model-caption') as HTMLElement).hidden = false;
    (this.host.querySelector('.mouse-hints') as HTMLElement).hidden = false;
    this.host.querySelector('.model-title')!.textContent = record.name.replace(/\.(stl|step|stp|glb)$/i, '');
    this.host.querySelector('.mode-text')!.textContent = `${parsed.triangles.toLocaleString('ja-JP')} 三角形 · ${formatSize(record.size)}`;
    this.canvasHost.classList.remove('model-enter'); void this.canvasHost.offsetWidth; this.canvasHost.classList.add('model-enter');
    this.iosAr.setModel({ record, parsed, uploading: this.uploading > 0 });
    this.renderLibrary(); this.onModelSelected?.(record, parsed); this.trimCache();
  }

  private setExplosion(value:number):void {
    this.explosion=Math.max(0,Math.min(1,value));applyExplosion(this.assemblyParts,this.explosion);
    (this.host.querySelector('.explode-range') as HTMLInputElement).value=String(Math.round(this.explosion*100));
    this.host.querySelector('.explode-controls output')!.textContent=`${Math.round(this.explosion*100)}%`;
    if(this.lines)this.lines.visible=this.explosion===0;
    this.host.querySelector('.dimension-labels')!.classList.toggle('is-exploded',this.explosion>0);
    if(this.shadow)this.shadow.visible=this.explosion===0;
    const theta=this.theta,phi=this.phi;this.fitCamera();this.theta=theta;this.phi=phi;
  }

  private fitCamera(): void {
    if (!this.parsed) return;
    const radius = this.explosion>0 && this.model instanceof Group ? assemblyRadius(this.model) : this.parsed.geometry.boundingSphere?.radius ?? .1;
    const aspect = this.camera.aspect;
    const halfFov = Math.atan(Math.tan(this.camera.fov * Math.PI / 360) * Math.min(aspect, 1));
    this.initialRadius = this.radius = radius / Math.sin(halfFov) * 1.34;
    this.camera.near = Math.max(radius / 1000, .000001); this.camera.far = Math.max(radius * 100, 100); this.camera.updateProjectionMatrix();
    this.theta = Math.PI / 4; this.phi = 1.12; this.target.set(0, 0, 0); this.lastInput = performance.now();
  }

  private buildDimensions(parsed: ParsedModel): void {
    if (this.lines) { this.group.remove(this.lines); this.lines.geometry.dispose(); (this.lines.material as LineBasicMaterial).dispose(); }
    const { width, height, depth } = parsed.dimensions;
    const x = width * .0005, y = height * .0005, z = depth * .0005;
    const gap = Math.max(x, y, z) * .24;
    const tick = gap * .18;
    const segments: number[] = [];
    const line = (a: number[], b: number[]) => segments.push(...a, ...b);
    line([-x, -y - gap, z + gap], [x, -y - gap, z + gap]);
    for (const edge of [-x, x]) line([edge, -y - gap - tick, z + gap], [edge, -y + tick, z + gap]);
    line([-x - gap, -y - gap, -z], [-x - gap, -y - gap, z]);
    for (const edge of [-z, z]) line([-x - gap - tick, -y - gap, edge], [-x + tick, -y - gap, edge]);
    line([x + gap, -y, -z - gap], [x + gap, y, -z - gap]);
    for (const edge of [-y, y]) line([x - tick, edge, -z - gap], [x + gap + tick, edge, -z - gap]);
    const geometry = new BufferGeometry(); geometry.setAttribute('position', new Float32BufferAttribute(segments, 3));
    this.lines = new LineSegments(geometry, new LineBasicMaterial({ color: 0x879c9f, transparent: true, opacity: .48, depthTest: false }));
    this.lines.renderOrder = 2; this.group.add(this.lines);
    this.dimensionPoints = [new Vector3(0, -y - gap * 1.52, z + gap), new Vector3(-x - gap * 1.9, -y - gap, 0), new Vector3(x + gap * 1.8, 0, -z - gap)];
    [width, depth, height].forEach((value, index) => { this.labels[index]!.textContent = `${['幅', '奥行', '高さ'][index]} ${value.toLocaleString('ja-JP', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} mm`; });
    if (this.shadow) { this.shadow.visible = true; this.shadow.position.y = -y - gap * .28; this.shadow.scale.set(Math.max(x, z) * 2.4, Math.max(x, z) * 2.4, 1); }
  }

  private frame = (time: number): void => {
    if (this.disposed) return;
    const delta = Math.min((time - this.previousTime) / 1000, .05); this.previousTime = time;
    if (this.renderer && !this.immersive && !document.hidden) {
      this.playback?.update(delta);
      if (this.model && !this.pointers.size && time - this.lastInput > 3000 && !reducedMotion) this.group.rotation.y += delta * .12;
      this.camera.position.set(this.target.x + this.radius * Math.sin(this.phi) * Math.sin(this.theta), this.target.y + this.radius * Math.cos(this.phi), this.target.z + this.radius * Math.sin(this.phi) * Math.cos(this.theta));
      this.camera.lookAt(this.target);
      this.renderer.render(this.scene, this.camera);
      if (this.model) for (let index = 0; index < this.dimensionPoints.length; index++) {
        this.temp.copy(this.dimensionPoints[index]!); this.group.localToWorld(this.temp); this.temp.project(this.camera);
        const label = this.labels[index]!; label.style.transform = `translate(${this.canvasHost.offsetLeft + (this.temp.x * .5 + .5) * this.canvasHost.clientWidth}px,${this.canvasHost.offsetTop + (-this.temp.y * .5 + .5) * this.canvasHost.clientHeight}px) translate(-50%,-50%)`;
        label.style.visibility = this.temp.z > 1 || this.temp.z < -1 ? 'hidden' : 'visible';
      }
    }
    this.requestId = requestAnimationFrame(this.frame);
  };

  private resize(): void {
    const width = this.canvasHost.clientWidth, height = this.canvasHost.clientHeight;
    if (!width || !height) return;
    const previous = this.camera.aspect; this.camera.aspect = width / height; this.camera.updateProjectionMatrix(); this.renderer?.setSize(width, height);
    if (Math.abs(previous - this.camera.aspect) > .2) this.fitCamera();
  }

  async openFiles(files: File[]): Promise<void> {
    if (this.deleting.size) { this.notify('削除が終わってからファイルを追加してください。'); return; }
    if (this.uploading) { this.notify('保存が終わってから次のファイルを追加してください。'); return; }
    for (const file of files) {
      if (!/\.(stl|step|stp|glb)$/i.test(file.name)) { this.notify('STL・STEP・GLBファイル（.stl / .step / .stp / .glb）を選んでください。'); continue; }
      if (file.size > this.library.limits.maxFileBytes) { this.notify('50 MB以下のSTL・STEP・GLBファイルを選んでください。'); continue; }
      if (this.library.models.length + this.pending.length >= this.library.limits.maxModels) { this.notify('保存できるモデル数の上限に達しました。'); break; }
      this.arDeepLink.onUserManualSelection();
      let local: ModelRecord | null = null;
      this.uploading++; this.status.textContent = 'モデルを読み込み中…';
      try {
        if(/\.(step|stp)$/i.test(file.name)){
          this.status.textContent='STEPをアップロード・変換中… 部品構成を読み取っています';
          if(!this.connected)await this.library.refresh();
          const saved=await this.library.save(file);
          await this.show(saved);
          this.status.textContent=`STEPを保存しました · ${saved.partCount??1} 部品`;
          continue;
        }
        const parsed = await (/\.glb$/i.test(file.name)?loadGLB:loadSTL)(await file.arrayBuffer());
        const thumbnail = await this.thumbnail(parsed);
        local = { id: `pending-${crypto.randomUUID()}`, name: file.name, createdAt: new Date().toISOString(), size: file.size, dimensions: parsed.dimensions, triangles: parsed.triangles, modelUrl: URL.createObjectURL(file), thumbnailUrl: URL.createObjectURL(thumbnail) };
        this.cache.set(local.id, parsed); this.pending.unshift(local); ++this.selectionVersion; this.display(local, parsed);
        this.status.textContent = parsed.triangles > 100_000 ? '表示用モデルを軽量化中… プレビューは操作できます' : '保存中… プレビューは操作できます';
        if (!this.connected) await this.library.refresh();
        const saved = await this.library.save(file, thumbnail);
        this.failedPendingIds.delete(local.id);
        this.cache.set(saved.id, parsed); this.cache.delete(local.id);
        this.pending = this.pending.filter((item) => item.id !== local!.id);
        if (this.active?.id === local.id) { this.active = saved; this.onModelSelected?.(saved, parsed); }
        URL.revokeObjectURL(local.modelUrl); if (local.thumbnailUrl) URL.revokeObjectURL(local.thumbnailUrl);
        if (saved.optimization && saved.optimization.triangles < parsed.triangles) {
          // Swap the immediate full-detail local preview for the server-generated display copy.
          this.cache.delete(saved.id);
          if (this.active?.id === saved.id) await this.show(saved);
          if (this.parsed !== parsed) disposeParsed(parsed);
          else this.cache.set(saved.id, parsed);
        } else if (this.active?.id === saved.id) {
          this.iosAr.setModel({ record: saved, parsed, uploading: false });
        }
        this.status.textContent = (this.library.storage === 'cloud' ? 'クラウドに保存しました' : 'この開発サーバーに保存しました') + (saved.optimization && saved.optimization.triangles < saved.triangles ? ' · 表示用に軽量化済み' : saved.optimization?.status === 'failed' ? ' · 軽量化できなかったため元の形状を表示' : ''); this.renderLibrary();
      } catch (error) {
        if (local) this.failedPendingIds.add(local.id);
        this.status.textContent = local ? '保存できませんでした · モデルはプレビューのみ' : 'もう一度ファイルを選んでください';
        this.notify(error instanceof Error ? error.message : '保存できませんでした。接続を確認してください。');
      } finally {
        this.uploading--;
        if (this.active && this.parsed) this.iosAr.setModel({ record: this.active, parsed: this.parsed, uploading: this.uploading > 0 });
        else this.renderIosArDialog(this.iosAr.getState());
      }
    }
  }

  private async thumbnail(parsed: ParsedModel): Promise<Blob> {
    if (!this.renderer) throw new Error('3D表示を開始できないため、モデルを保存できません。');
    const scene = new Scene(); scene.background = new Color(0xf2f4f4);
    scene.add(new HemisphereLight(0xffffff, 0x829095, 3.3)); const light = new DirectionalLight(0xffffff, 3.4); light.position.set(4, 7, 5); scene.add(light);
    const mesh = parsed.scene ? cloneModelScene(parsed.scene) : new Mesh(parsed.geometry, this.material); scene.add(mesh);
    const sphere = parsed.geometry.boundingSphere!; const camera = new PerspectiveCamera(34, 1, Math.max(sphere.radius / 100, .000001), Math.max(sphere.radius * 100, 100));
    const distance = sphere.radius / Math.sin(17 * Math.PI / 180) * 1.15; camera.position.set(distance * .65, distance * .43, distance * .65); camera.lookAt(0, 0, 0);
    const renderer = this.renderer; const previous = renderer.getPixelRatio(); const width = this.canvasHost.clientWidth, height = this.canvasHost.clientHeight;
    renderer.setPixelRatio(1); renderer.setSize(360, 360, false); renderer.render(scene, camera);
    const blob = await new Promise<Blob>((resolve, reject) => renderer.domElement.toBlob((result) => result ? resolve(result) : reject(new Error('サムネイルを作成できませんでした。')), 'image/png'));
    renderer.setPixelRatio(previous); renderer.setSize(width, height); scene.clear();
    if(parsed.scene)disposeModelScene(mesh);
    return blob;
  }

  private renderLibrary(): void {
    const records = [...this.pending, ...this.library.models];
    this.host.querySelector('.model-count')!.textContent = String(records.length).padStart(2, '0');
    const storage = this.host.querySelector('.storage-text')!;
    storage.textContent = this.connected ? this.library.storage === 'cloud' ? 'クラウドと同期' : '開発サーバーに保存' : 'ライブラリに接続中';
    this.host.querySelector('.storage-line')!.classList.toggle('is-connected', this.connected);
    this.list.replaceChildren();
    if (!records.length) {
      const empty = document.createElement('div'); empty.className = 'library-empty'; empty.innerHTML = `<div>${cubeIcon}</div><p>まだモデルがありません</p><span>追加したモデルが<br>ここに並びます。</span>`; this.list.append(empty); return;
    }
    records.forEach((record, index) => {
      const card = document.createElement('div'); card.className = `model-card${record.id === this.active?.id ? ' selected' : ''}`; card.dataset.id = record.id;
      const open = document.createElement('button'); open.type = 'button'; open.className = 'model-card-open'; open.setAttribute('aria-pressed', String(record.id === this.active?.id)); open.setAttribute('aria-label', `${record.name}を表示`); open.disabled = this.deleting.has(record.id);
      const imageHost = document.createElement('div'); imageHost.className = 'model-card-image';
      if (record.thumbnailUrl) { const image = document.createElement('img'); image.src = record.thumbnailUrl; image.alt = ''; image.loading = 'lazy'; imageHost.append(image); } else imageHost.innerHTML = cubeIcon;
      const indexLabel = document.createElement('span'); indexLabel.className = 'card-index'; indexLabel.textContent = String(index + 1).padStart(2, '0'); imageHost.append(indexLabel);
      const info = document.createElement('div'); info.className = 'model-card-info';
      const name = document.createElement('span'); name.className = 'card-name'; name.textContent = record.name; name.title = record.name;
      const meta = document.createElement('span'); meta.className = 'card-meta'; meta.textContent = `${formatSize(record.size)}${record.optimization && record.optimization.size < record.size ? ` → ${formatSize(record.optimization.size)} · 軽量化済み` : record.id.startsWith('pending-') ? ' · 未保存' : record.format === 'step' ? ` · STEP · ${record.partCount??1} 部品` : record.format === 'glb' ? ' · GLB' : ' · STL'}`;
      info.append(name, meta); open.append(imageHost, info); open.addEventListener('click', () => { this.arDeepLink.onUserManualSelection(); void this.show(record); }); card.append(open);
      if (!record.id.startsWith('pending-')) {
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'model-delete'; remove.title = 'ライブラリから削除'; remove.setAttribute('aria-label', `${record.name}を削除`); remove.disabled = this.deleting.has(record.id);
        remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 10v7m4-7v7"/></svg>';
        if (remove.disabled) { remove.textContent = '…'; card.setAttribute('aria-busy', 'true'); }
        remove.addEventListener('click', () => void this.removeModel(record)); card.append(remove);
      }
      this.list.append(card);
    });
  }

  private clearModel(): void {
    ++this.selectionVersion;
    this.playback?.dispose(); this.playback = null;
    if (this.model) { this.group.remove(this.model); if (this.parsed?.scene) disposeModelScene(this.model); }
    disposeAssembly(this.assemblyParts);
    this.model = null; this.parsed = null; this.active = null; this.assemblyParts = []; this.explosion = 0;
    if (this.lines) { this.group.remove(this.lines); this.lines.geometry.dispose(); (this.lines.material as LineBasicMaterial).dispose(); this.lines = null; }
    this.dimensionPoints = []; if (this.shadow) this.shadow.visible = false;
    this.host.classList.remove('has-model', 'explosion-open');
    for (const selector of ['.model-caption', '.mouse-hints', '.quest-access-guide', '.explode-controls']) (this.host.querySelector(selector) as HTMLElement).hidden = true;
    this.host.querySelector('.model-title')!.textContent = ''; this.host.querySelector('.mode-text')!.textContent = 'STL VIEWER';
    this.iosAr.setModel(null);
    this.resize();
  }

  private reconcileLibrary(): void {
    const present = new Set(this.library.models.map(model => model.id));
    const removedActive = !!this.active && !this.active.id.startsWith('pending-') && !present.has(this.active.id);
    if (removedActive) this.clearModel();
    for (const [id, parsed] of this.cache) if (!id.startsWith('pending-') && !present.has(id)) {
      this.cache.delete(id); if (parsed !== this.parsed && ![...this.cache.values()].includes(parsed)) disposeParsed(parsed);
    }
    if (removedActive) {
      if (this.arDeepLink.getState().blockAutoSelect) {
        this.arDeepLink.onLibraryLoaded(this.library.models);
        this.syncIosArView();
      } else if (this.library.models[0]) {
        void this.show(this.library.models[0]);
      } else {
        this.status.textContent = 'モデルを置くだけで、自動保存。';
      }
    }
  }

  private removeModel(record: ModelRecord): void {
    if (this.uploading) { this.notify('保存が終わってから削除してください。'); return; }
    if (this.deleting.has(record.id)) return;
    this.deleteTarget = record;
    this.deleteDialog.querySelector('.delete-model-name')!.textContent = record.name;
    if (!this.deleteDialog.open) this.deleteDialog.showModal();
  }

  private async performRemove(record: ModelRecord): Promise<void> {
    if (this.deleting.has(record.id)) return;
    this.deleting.add(record.id); this.renderLibrary();
    try { await this.library.remove(record.id); this.notify(`「${record.name}」を削除しました。`); }
    catch (error) { this.notify(error instanceof Error ? error.message : '削除できませんでした。接続を確認して再度お試しください。'); }
    finally { this.deleting.delete(record.id); this.renderLibrary(); }
  }

  private trimCache(): void {
    if (this.cache.size <= 6) return;
    for (const [id, parsed] of this.cache) {
      if (this.cache.size <= 6) break;
      if (id === this.active?.id || this.pending.some((item) => item.id === id)) continue;
      disposeParsed(parsed); this.cache.delete(id);
    }
  }

  private setStorageOffline(): void { this.host.querySelector('.storage-text')!.textContent = '接続を確認してください'; this.host.querySelector('.storage-line')!.classList.remove('is-connected'); }

  private openShare(): void {
    const shareURL = getShareURL(this.currentHref()),url=new URL(shareURL);
    const launch = this.dialog.querySelector('.web-launch') as HTMLAnchorElement;
    launch.href = `https://www.oculus.com/open_url/?url=${encodeURIComponent(shareURL)}`;
    this.dialog.querySelector('.share-url')!.textContent = shareURL;
    const note = this.dialog.querySelector('.share-note')!;
    note.textContent = /^(localhost|127\.0\.0\.1)$/.test(url.hostname) || url.protocol !== 'https:' ? 'Questからは、同じWi-FiのHTTPS URLまたは公開URLで開いてください。' : 'Quest上では「ブラウザで表示」を押してください。';
    void this.renderQrCode(this.dialog.querySelector('.qr-code')!, shareURL);
    this.dialog.showModal();
  }

  private currentHref(): string {
    return this.initialUrlOverride ?? (typeof location !== 'undefined' ? location.href : APP_URL);
  }

  private getActiveSaveState(): IosArModelSaveState {
    if (!this.active) return 'unsaved';
    if (!isSavedModelId(this.active.id)) {
      if (this.failedPendingIds.has(this.active.id)) return 'save-failed';
      return this.uploading > 0 ? 'saving' : 'unsaved';
    }
    return 'saved';
  }

  private syncIosArView(): void {
    this.renderIosAr(this.iosAr.getState());
    const deepLink = this.arDeepLink.getState();
    if (deepLink.shouldOpenDialog && !this.iosArDialog.open && typeof this.iosArDialog.showModal === 'function') {
      this.iosArDialog.showModal();
    }
  }

  private renderIosAr(state: QuickLookState): void {
    const deepLink = this.arDeepLink.getState();
    const hasDeepLinkError = Boolean(deepLink.errorMessage);
    const ready = !hasDeepLinkError && state.status === 'ready' && !!state.href && !!state.download;
    const label = this.iosArButton.querySelector('.ios-ar-label')!;
    const linkLabel = this.iosArLink.querySelector('.ios-ar-label')!;

    this.iosArLink.hidden = !ready;
    this.iosArButton.hidden = ready;
    this.iosArButton.classList.toggle('is-error', hasDeepLinkError || state.status === 'error');
    this.iosArButton.classList.toggle(
      'is-busy',
      !hasDeepLinkError && (
        deepLink.phase === 'loading-library' ||
        deepLink.phase === 'loading-model' ||
        state.status === 'preparing' ||
        state.status === 'waiting-optimization'
      ),
    );

    if (ready) {
      this.iosArLink.href = state.href!;
      this.iosArLink.download = state.download!;
      linkLabel.textContent = 'iPhone / iPadでAR表示';
      this.iosArLink.title = 'Apple AR Quick Lookで実寸表示';
    } else {
      this.iosArLink.removeAttribute('href');
      this.iosArLink.removeAttribute('download');
      const busy = !hasDeepLinkError && (
        deepLink.phase === 'loading-library' ||
        deepLink.phase === 'loading-model' ||
        state.status === 'preparing' ||
        state.status === 'waiting-optimization'
      );
      this.iosArButton.disabled = busy;
      this.iosArButton.setAttribute('aria-busy', String(busy));
      if (deepLink.phase === 'loading-library' || deepLink.phase === 'loading-model') label.textContent = 'モデルを読み込み中…';
      else if (state.status === 'preparing') label.textContent = 'ARデータを準備中…';
      else if (state.status === 'waiting-optimization') label.textContent = '軽量化後にAR準備…';
      else if (hasDeepLinkError || state.status === 'error') label.textContent = 'AR準備に失敗（確認）';
      else label.textContent = 'iPhone / iPadでAR表示';
      this.iosArButton.title = deepLink.errorMessage ?? state.message;
    }

    let statusText = '';
    if (hasDeepLinkError) {
      statusText = deepLink.errorMessage!;
    } else if (deepLink.phase === 'loading-library' || deepLink.phase === 'loading-model') {
      statusText = '指定されたモデルを読み込んでいます…';
    } else if (state.environment.supported) {
      if (state.status === 'preparing' || state.status === 'waiting-optimization' || state.status === 'error' || state.status === 'unsupported-model') {
        statusText = state.message;
      } else if (state.status === 'ready' && state.requiresRetapHint) {
        statusText = '実寸ARの準備ができました。ボタンをタップして起動してください。';
      } else if (state.status === 'ready' && state.notes.length > 0) {
        statusText = state.notes[0]!;
      }
    }
    this.iosArStatus.textContent = statusText;
    this.iosArStatus.hidden = !statusText;
    this.iosArStatus.classList.toggle('is-error', hasDeepLinkError || state.status === 'error');

    this.renderIosArDialog(state);
  }

  private renderIosArDialog(state: QuickLookState): void {
    const deepLink = this.arDeepLink.getState();
    const hasDeepLinkError = Boolean(deepLink.errorMessage);
    const statusEl = this.iosArDialog.querySelector('.ios-ar-dialog-status')!;
    const modelEl = this.iosArDialog.querySelector('.ios-ar-dialog-model') as HTMLElement;
    const errorEl = this.iosArDialog.querySelector('.ios-ar-dialog-error') as HTMLElement;
    const notesEl = this.iosArDialog.querySelector('.ios-ar-dialog-notes') as HTMLElement;
    const launchEl = this.iosArDialog.querySelector('.ios-ar-dialog-launch') as HTMLAnchorElement;
    const retryEl = this.iosArDialog.querySelector('.ios-ar-retry') as HTMLButtonElement;
    const shareBox = this.iosArDialog.querySelector('.ios-ar-share-box') as HTMLElement;
    const qrCanvas = this.iosArDialog.querySelector('.ios-ar-qr') as HTMLCanvasElement;
    const qrDisabled = this.iosArDialog.querySelector('.ios-ar-qr-disabled') as HTMLElement;
    const urlEl = this.iosArDialog.querySelector('.ios-ar-url') as HTMLElement;
    const copyButton = this.iosArDialog.querySelector('.ios-ar-copy') as HTMLButtonElement;
    const qrHint = this.iosArDialog.querySelector('.ios-ar-qr-hint') as HTMLElement;
    const shareNote = this.iosArDialog.querySelector('.ios-ar-share-note') as HTMLElement;
    const questLink = this.iosArDialog.querySelector('.ios-ar-open-quest') as HTMLButtonElement;

    const shareState = resolveIosArShareState({
      environment: state.environment,
      activeModel: hasDeepLinkError ? null : this.active,
      saveState: this.getActiveSaveState(),
      targetError: deepLink.errorMessage,
      currentHref: this.currentHref(),
    });

    if (deepLink.phase === 'loading-library') {
      statusEl.textContent = 'ライブラリから指定されたモデルを読み込んでいます…';
    } else if (deepLink.phase === 'loading-model') {
      statusEl.textContent = '指定されたモデルを読み込んでいます…';
    } else if (hasDeepLinkError) {
      statusEl.textContent = '指定されたモデルのAR準備を開始できませんでした。';
    } else if (deepLink.phase === 'ready' && state.status === 'ready') {
      statusEl.textContent = '指定されたモデルの実寸ARデータの準備ができました。下のボタンをタップしてApple AR Quick Lookを起動してください。';
    } else if (!state.environment.supported && shareState.status !== 'ready') {
      statusEl.textContent = shareState.message;
    } else {
      statusEl.textContent = state.message;
    }

    if (!hasDeepLinkError && this.active) {
      const { width, depth, height } = this.active.dimensions;
      const fmt = (v: number) => v.toLocaleString('ja-JP', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
      modelEl.textContent = `選択中: ${this.active.name}（幅 ${fmt(width)} × 奥行 ${fmt(depth)} × 高さ ${fmt(height)} mm）`;
      modelEl.hidden = false;
    } else if (!hasDeepLinkError && deepLink.selectedModel) {
      modelEl.textContent = `読み込み中: ${deepLink.selectedModel.name}`;
      modelEl.hidden = false;
    } else {
      modelEl.textContent = '';
      modelEl.hidden = true;
    }

    const errorDetail = deepLink.errorMessage ?? state.errorDetail;
    if (errorDetail) {
      errorEl.textContent = errorDetail;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }

    notesEl.replaceChildren();
    if (!hasDeepLinkError && state.notes.length > 0) {
      for (const note of state.notes) {
        const li = document.createElement('li');
        li.textContent = note;
        notesEl.append(li);
      }
      notesEl.hidden = false;
    } else {
      notesEl.hidden = true;
    }

    const ready = !hasDeepLinkError && state.status === 'ready' && !!state.href && !!state.download;
    launchEl.hidden = !ready;
    if (ready) {
      launchEl.href = state.href!;
      launchEl.download = state.download!;
    } else {
      launchEl.removeAttribute('href');
      launchEl.removeAttribute('download');
    }

    retryEl.hidden = hasDeepLinkError || !state.canRetry;

    const showShare = !state.environment.supported;
    shareBox.hidden = !showShare;
    this.currentIosArShareUrl = showShare ? shareState.url : null;
    if (showShare) {
      const isInAppIos = state.environment.reason === 'open-in-safari';
      if (shareState.qrEnabled && shareState.url) {
        qrCanvas.hidden = false;
        qrDisabled.hidden = true;
        if (this.lastIosArQrUrl !== shareState.url) {
          this.lastIosArQrUrl = shareState.url;
          void this.renderQrCode(qrCanvas, shareState.url);
        }
      } else {
        qrCanvas.hidden = true;
        qrDisabled.hidden = isInAppIos;
        qrDisabled.textContent = shareState.status === 'saving' ? '保存中…' : 'QR無効';
        this.lastIosArQrUrl = null;
        const ctx = qrCanvas.getContext?.('2d');
        ctx?.clearRect(0, 0, qrCanvas.width, qrCanvas.height);
      }

      urlEl.textContent = shareState.url ?? '';
      urlEl.hidden = !shareState.url;
      copyButton.disabled = !shareState.copyEnabled;
      qrHint.textContent = shareState.hint;
      shareNote.textContent = shareState.message;
      questLink.hidden = !shareState.showQuestLink;
    }
  }

  private openIosArDialog(): void {
    this.renderIosArDialog(this.iosAr.getState());
    if (!this.iosArDialog.open && typeof this.iosArDialog.showModal === 'function') this.iosArDialog.showModal();
  }

  private async copyURL(url: string | null, button: Element = this.dialog.querySelector('.copy-button')!): Promise<void> {
    if (!url) return;
    try {
      const copied = await copyTextToClipboard(url);
      if (!copied) throw new Error('clipboard unavailable');
      button.textContent = 'コピーしました ✓';
      setTimeout(() => { button.innerHTML = 'URLをコピー <span>↗</span>'; }, 2000);
    } catch {
      this.notify('URLをコピーできませんでした。アドレスバーのURLをコピーしてください。');
    }
  }

  dispose(): void {
    this.unsubscribeIosAr?.();
    this.unsubscribeIosAr = null;
    this.iosAr.dispose();
    this.gallery.dispose();
    this.playback?.dispose();if(this.model&&this.parsed?.scene)disposeModelScene(this.model);
    this.disposed = true; cancelAnimationFrame(this.requestId); clearInterval(this.pollTimer); clearTimeout(this.toastTimer); this.resizeObserver.disconnect();
    document.removeEventListener('visibilitychange',this.refreshOnReturn);window.removeEventListener('focus',this.refreshOnReturn);
    disposeAssembly(this.assemblyParts);
    for (const model of new Set(this.cache.values())) disposeParsed(model);
    this.material.dispose(); this.lines?.geometry.dispose(); (this.lines?.material as LineBasicMaterial | undefined)?.dispose();
    if (this.shadow) { this.shadow.geometry.dispose(); const material = this.shadow.material as MeshBasicMaterial; material.map?.dispose(); material.dispose(); }
    this.pending.forEach((record) => { URL.revokeObjectURL(record.modelUrl); if (record.thumbnailUrl) URL.revokeObjectURL(record.thumbnailUrl); });
    this.renderer?.dispose(); this.host.remove();
  }
}



