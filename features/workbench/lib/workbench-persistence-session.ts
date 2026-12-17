'use client';

import { readArtworkLimitError } from '@/lib/artwork-limit-error';
import { artworkLimitCopy, fitsDisplayBudget } from './artwork-geometry';
import {
  type ArtworkBundle,
  createArtworkReadGate,
  isAbortError,
  type PreparedArtwork,
  readArtworkBundle,
} from './artwork-source';
import { editWorkbench, type WorkbenchEdit } from './edit-workbench';
import {
  measureImageBlob,
  preparedArtworkBundle,
  readPreparedArtwork,
} from './read-image-preview-data';
import {
  createWorkbenchArtworkStore,
  type WorkbenchArtworkStore,
  type WorkbenchCommitResult,
  type WorkbenchStoredRecord,
  type WorkbenchStoreReason,
} from './workbench-artwork-store';
import {
  defaultMagicItemWorkbenchState,
  type MagicItemWorkbenchState,
  type WorkbenchItemDetails,
  withArtworkChoice,
  withItemDetails,
} from './workbench-options';
import {
  decodeImageDataUrl,
  encodeWorkbenchEnvelopeV8,
  parseImageDataUrl,
  parseWorkbenchStorageJson,
  peekWorkbenchAssetKey,
  previewDataUrlToBlob,
  readBlobAsDataUrl,
} from './workbench-persistence';

export const WORKBENCH_AUTOSAVE_DELAY_MS = 400;
export const WORKBENCH_LOAD_TIMEOUT_MS = 5000;

export const workbenchPersistenceCopy = {
  loading: 'Loading saved workbench.',
  unavailable:
    'Cannot save in this browser. You can still edit and export this tab. Reload to try again. Unsaved edits are lost on reload.',
  blocked:
    'Browser storage is blocked. You can still edit and export this tab. Reload to try again. Unsaved edits are lost on reload.',
  timeout:
    'Saved workbench did not load in time. You can still edit and export this tab. Reload to try again. Unsaved edits are lost on reload.',
  quota:
    'Browser storage is full. You can still edit and export this tab. Reload to try again. Unsaved edits are lost on reload.',
  conflict:
    'This tab is out of date. Reload to keep saving. You can still export this tab. Unsaved edits are lost on reload.',
  reset: 'An older saved card was cleared. You are editing a new card.',
  corrupt:
    'Saved artwork cannot be read. Reload, or replace the image, to save again. You can still export this tab.',
  saveFailed:
    'Could not save. You can still edit and export this tab. Reload to try again. Unsaved edits are lost on reload.',
  clearFailed:
    'Could not clear saved artwork. The last save is unchanged. Reload to try again. Unsaved edits are lost on reload.',
  imageUnreadable: 'Could not read that image. Choose a different one.',
  imageTooLarge: artworkLimitCopy.savedTooLarge,
  imageSavingPaused:
    'Saving is paused. Edits will be lost on reload. Choose another image or clear it to resume saving.',
} as const;

export function workbenchImageFailureNotice(reason?: string): string {
  const lead = reason?.trim() || workbenchPersistenceCopy.imageUnreadable;
  return `${lead} ${workbenchPersistenceCopy.imageSavingPaused}`;
}

export type WorkbenchDraftArtwork =
  | { status: 'empty' }
  | { status: 'preparing'; selectedFile: File }
  | {
      status: 'ready';
      selectedFile: File;
      logicalSize: { width: number; height: number };
    }
  | { status: 'failed' };

export type WorkbenchDraft = {
  renderState: MagicItemWorkbenchState;
  artwork: WorkbenchDraftArtwork;
  formSync: 'keep' | 'reset';
  revision: number;
};

export type WorkbenchSessionSnapshot =
  | { phase: 'loading' }
  | { phase: 'settled'; draft: WorkbenchDraft; notice: string | null };

export interface WorkbenchClock {
  setTimeout(callback: () => void, delayMs: number): { cancel: () => void };
}

export interface WorkbenchPersistenceSession {
  start(): void;
  dispose(): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): WorkbenchSessionSnapshot;
  editItemDetails(details: WorkbenchItemDetails): void;
  editWorkbench(edit: WorkbenchEdit): void;
  selectArtwork(file: File | undefined): void;
  captureArtwork(): ArtworkBundle | null;
  notifyStoreDisconnected(): void;
}

export interface WorkbenchPersistenceDeps {
  store: WorkbenchArtworkStore;
  readArtwork: (
    file: File,
    isCancelled: () => boolean,
  ) => Promise<PreparedArtwork>;
  blobToDataUrl: (blob: Blob) => Promise<string>;
  decodeImageDataUrl: (dataUrl: string) => Promise<boolean>;
  measureImageDataUrl?: (
    dataUrl: string,
  ) => Promise<{ width: number; height: number } | null>;
  clock?: WorkbenchClock;
  createAssetKey?: () => string;
  warn?: (message: string) => void;
  loadTimeoutMs?: number;
  autosaveMs?: number;
}

type PersistenceMode = 'autosave' | 'recover' | 'frozen';
type ArtworkStatus = 'empty' | 'preparing' | 'ready' | 'failed';

function systemWorkbenchClock(): WorkbenchClock {
  return {
    setTimeout(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      return {
        cancel() {
          clearTimeout(timer);
        },
      };
    },
  };
}

function messageFor(
  reason: WorkbenchStoreReason | 'timeout' | 'conflict',
): string {
  switch (reason) {
    case 'blocked':
      return workbenchPersistenceCopy.blocked;
    case 'quota':
      return workbenchPersistenceCopy.quota;
    case 'timeout':
      return workbenchPersistenceCopy.timeout;
    case 'conflict':
      return workbenchPersistenceCopy.conflict;
    case 'corrupt':
      return workbenchPersistenceCopy.corrupt;
    case 'unavailable':
      return workbenchPersistenceCopy.unavailable;
    default:
      return workbenchPersistenceCopy.saveFailed;
  }
}

export function createWorkbenchAssetKey(webCrypto: Crypto = crypto): string {
  if (typeof webCrypto.randomUUID === 'function') {
    return webCrypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  webCrypto.getRandomValues(bytes);
  const version = bytes[6] ?? 0;
  const variant = bytes[8] ?? 0;
  bytes[6] = (version & 0x0f) | 0x40;
  bytes[8] = (variant & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function withoutPreview(
  state: MagicItemWorkbenchState,
): MagicItemWorkbenchState {
  return {
    ...state,
    imagePreviewUrl: '',
  };
}

function selectedFileFromArtwork(
  status: ArtworkStatus,
  file: File | undefined,
): File | undefined {
  if (status === 'preparing' || status === 'ready') {
    return file;
  }
  return undefined;
}

function buildDraftArtwork(
  status: ArtworkStatus,
  file: File | undefined,
  logicalSize: { width: number; height: number } | null,
): WorkbenchDraftArtwork {
  switch (status) {
    case 'empty':
      return { status: 'empty' };
    case 'preparing':
      return { status: 'preparing', selectedFile: file as File };
    case 'ready':
      return {
        status: 'ready',
        selectedFile: file as File,
        logicalSize: logicalSize as { width: number; height: number },
      };
    case 'failed':
      return { status: 'failed' };
  }
}

function artworkDraftEqual(
  left: WorkbenchDraftArtwork,
  right: WorkbenchDraftArtwork,
): boolean {
  if (left.status !== right.status) {
    return false;
  }
  switch (left.status) {
    case 'empty':
    case 'failed':
      return true;
    case 'preparing':
      return (
        right.status === 'preparing' && left.selectedFile === right.selectedFile
      );
    case 'ready':
      return (
        right.status === 'ready' &&
        left.selectedFile === right.selectedFile &&
        left.logicalSize.width === right.logicalSize.width &&
        left.logicalSize.height === right.logicalSize.height
      );
  }
}

export function createWorkbenchPersistenceSession(
  deps: WorkbenchPersistenceDeps,
): WorkbenchPersistenceSession {
  const clock = deps.clock ?? systemWorkbenchClock();
  const loadTimeoutMs = deps.loadTimeoutMs ?? WORKBENCH_LOAD_TIMEOUT_MS;
  const autosaveMs = deps.autosaveMs ?? WORKBENCH_AUTOSAVE_DELAY_MS;
  const createAssetKey =
    deps.createAssetKey ?? (() => createWorkbenchAssetKey());
  const warn = deps.warn ?? ((message: string) => console.warn(message));

  let phase: 'loading' | 'settled' = 'loading';
  let mode: PersistenceMode = 'autosave';
  let notice: string | null = null;
  let recoveryNoticeBase: string | null = null;
  let warned = false;
  let disposed = false;
  let started = false;
  let hydrateGeneration = 0;
  let readEpoch = 0;
  let queueTicket = 0;
  let chain: Promise<void> = Promise.resolve();
  let artworkStatus: ArtworkStatus = 'empty';
  let artworkFile: File | undefined;
  let artworkLogicalSize: { width: number; height: number } | null = null;
  let formSync: 'keep' | 'reset' = 'keep';
  let draftRevision = 0;
  let durableAssetKey: string | null = null;
  let currentBundle: ArtworkBundle | null = null;
  let lastCommittedJson: string | null = null;
  let latestState: MagicItemWorkbenchState = defaultMagicItemWorkbenchState;
  let debounce: { cancel: () => void } | null = null;
  let loadTimer: { cancel: () => void } | null = null;
  let metadataQueued = false;
  const listeners = new Set<() => void>();

  let cachedSnapshot: WorkbenchSessionSnapshot = { phase: 'loading' };
  let cachedDraft: WorkbenchDraft | null = null;

  const rememberWarning = () => {
    if (warned) {
      return;
    }
    warned = true;
    warn(notice ?? workbenchPersistenceCopy.saveFailed);
  };

  const isCurrent = (generation: number) =>
    !disposed && generation === hydrateGeneration;

  const cancelDebounce = () => {
    debounce?.cancel();
    debounce = null;
  };

  const invalidateQueue = () => {
    queueTicket += 1;
    cancelDebounce();
    metadataQueued = false;
    deps.store.abortActive();
  };

  const enqueue = (task: () => Promise<void>) => {
    const ticket = queueTicket;
    chain = chain
      .then(async () => {
        if (ticket !== queueTicket || disposed) {
          return;
        }
        await task();
      })
      .then(
        () => undefined,
        () => undefined,
      );
  };

  const bumpDraft = (nextFormSync: 'keep' | 'reset') => {
    formSync = nextFormSync;
    draftRevision += 1;
  };

  const syncSnapshot = () => {
    if (phase === 'loading') {
      if (cachedSnapshot.phase !== 'loading') {
        cachedSnapshot = { phase: 'loading' };
        cachedDraft = null;
        for (const listener of listeners) {
          listener();
        }
      }
      return;
    }
    const nextArtwork = buildDraftArtwork(
      artworkStatus,
      artworkFile,
      artworkLogicalSize,
    );
    const nextDraft: WorkbenchDraft = {
      renderState: latestState,
      artwork: nextArtwork,
      formSync,
      revision: draftRevision,
    };
    if (
      cachedSnapshot.phase === 'settled' &&
      cachedDraft &&
      cachedDraft.renderState === nextDraft.renderState &&
      cachedDraft.formSync === nextDraft.formSync &&
      cachedDraft.revision === nextDraft.revision &&
      artworkDraftEqual(cachedDraft.artwork, nextDraft.artwork) &&
      cachedSnapshot.notice === notice
    ) {
      return;
    }
    cachedDraft = nextDraft;
    cachedSnapshot = {
      phase: 'settled',
      draft: nextDraft,
      notice,
    };
    for (const listener of listeners) {
      listener();
    }
  };

  const settleHydration = (
    generation: number,
    state: MagicItemWorkbenchState,
    imageFile: File | undefined,
    rawJson: string | null,
    assetKey: string | null,
    bundle: ArtworkBundle | null,
    logicalSize: { width: number; height: number } | null,
    nextNotice: string | null,
  ) => {
    if (!isCurrent(generation)) {
      return;
    }
    latestState = { ...state };
    durableAssetKey = assetKey;
    lastCommittedJson = rawJson;
    currentBundle = bundle;
    notice = nextNotice;
    artworkFile = imageFile;
    artworkLogicalSize = logicalSize;
    if (imageFile && logicalSize) {
      artworkStatus = 'ready';
    } else {
      artworkStatus = 'empty';
      artworkFile = undefined;
      artworkLogicalSize = null;
    }
    phase = 'settled';
    bumpDraft('reset');
    syncSnapshot();
  };

  const failClosed = (
    generation: number,
    reason: WorkbenchStoreReason | 'timeout',
  ) => {
    if (!isCurrent(generation) || phase === 'settled') {
      return;
    }
    mode = 'frozen';
    notice = messageFor(reason);
    rememberWarning();
    currentBundle = null;
    artworkStatus = 'empty';
    artworkFile = undefined;
    artworkLogicalSize = null;
    latestState = { ...defaultMagicItemWorkbenchState };
    settleHydration(
      generation,
      defaultMagicItemWorkbenchState,
      undefined,
      null,
      null,
      null,
      null,
      notice,
    );
  };

  const degrade = (
    generation: number,
    state: MagicItemWorkbenchState,
    retainedAssetKey: string | null = null,
  ) => {
    if (!isCurrent(generation) || phase === 'settled') {
      return;
    }
    mode = 'recover';
    notice = workbenchPersistenceCopy.corrupt;
    recoveryNoticeBase = workbenchPersistenceCopy.corrupt;
    rememberWarning();
    currentBundle = null;
    artworkStatus = 'empty';
    artworkFile = undefined;
    artworkLogicalSize = null;
    settleHydration(
      generation,
      withoutPreview(state),
      undefined,
      null,
      retainedAssetKey,
      null,
      null,
      notice,
    );
  };

  const freeze = (reason: WorkbenchStoreReason | 'timeout' | 'conflict') => {
    if (disposed || mode === 'frozen') {
      return;
    }
    mode = 'frozen';
    notice = messageFor(reason);
    rememberWarning();
    syncSnapshot();
  };

  const noteCommitFailure = (result: WorkbenchCommitResult) => {
    if (result.ok) {
      return;
    }
    if (result.reason === 'conflict') {
      freeze('conflict');
      return;
    }
    freeze(result.reason);
  };

  const recoverIfNeeded = () => {
    if (mode !== 'recover') {
      return;
    }
    mode = 'autosave';
    notice = null;
    recoveryNoticeBase = null;
    syncSnapshot();
    if (disposed) {
      return;
    }
    if (
      encodeWorkbenchEnvelopeV8(latestState, durableAssetKey) !==
      lastCommittedJson
    ) {
      enqueueMetadata();
    }
  };

  const scheduleDebouncedSave = () => {
    if (disposed || phase !== 'settled' || mode !== 'autosave') {
      return;
    }
    if (artworkStatus === 'preparing') {
      return;
    }
    cancelDebounce();
    debounce = clock.setTimeout(() => {
      debounce = null;
      enqueueMetadata();
    }, autosaveMs);
  };

  const enqueueMetadata = () => {
    if (
      metadataQueued ||
      disposed ||
      mode !== 'autosave' ||
      artworkStatus === 'preparing'
    ) {
      return;
    }
    metadataQueued = true;
    const ticket = queueTicket;
    enqueue(async () => {
      metadataQueued = false;
      if (
        ticket !== queueTicket ||
        disposed ||
        mode !== 'autosave' ||
        artworkStatus === 'preparing'
      ) {
        return;
      }
      const state = latestState;
      const assetKey = durableAssetKey;
      const json = encodeWorkbenchEnvelopeV8(state, assetKey);
      if (json === lastCommittedJson) {
        return;
      }
      const result = await deps.store.commit({
        kind: 'metadata',
        json,
        assetKey,
      });
      if (ticket !== queueTicket || disposed) {
        return;
      }
      if (!result.ok) {
        noteCommitFailure(result);
        return;
      }
      lastCommittedJson = json;
      const current = latestState;
      if (
        encodeWorkbenchEnvelopeV8(current, durableAssetKey) !== json &&
        mode === 'autosave'
      ) {
        enqueueMetadata();
      }
    });
  };

  const measureImage = async (dataUrl: string) => {
    if (deps.measureImageDataUrl) {
      return await deps.measureImageDataUrl(dataUrl);
    }
    return await measureImageBlob(previewDataUrlToBlob(dataUrl));
  };

  const fileFromArtworkSource = (
    bundle: ArtworkBundle,
    fileName: string,
    fallbackMime: string,
  ) => {
    return new File([bundle.source], fileName.trim() || 'image.png', {
      type: bundle.source.type || fallbackMime,
    });
  };

  const commitArtworkClear = () => {
    if (mode === 'frozen') {
      return;
    }
    const epoch = readEpoch;
    const ticket = queueTicket;
    enqueue(async () => {
      if (ticket !== queueTicket || epoch !== readEpoch || disposed) {
        return;
      }
      const snapshot = withArtworkChoice(latestState, null);
      const json = encodeWorkbenchEnvelopeV8(snapshot, null);
      const result = await deps.store.commit({
        kind: 'replace',
        json,
        assetKey: null,
        previousAssetKey: durableAssetKey,
      });
      if (result.ok) {
        durableAssetKey = null;
        lastCommittedJson = json;
      }
      if (ticket !== queueTicket || epoch !== readEpoch || disposed) {
        return;
      }
      if (!result.ok) {
        mode = 'frozen';
        notice = workbenchPersistenceCopy.clearFailed;
        rememberWarning();
        syncSnapshot();
      }
    });
  };

  const commitArtworkReplace = (
    epoch: number,
    assetKey: string,
    bundle: ArtworkBundle,
    state: MagicItemWorkbenchState,
  ) => {
    if (mode === 'frozen') {
      return;
    }
    const ticket = queueTicket;
    enqueue(async () => {
      if (ticket !== queueTicket || epoch !== readEpoch || disposed) {
        return;
      }
      const json = encodeWorkbenchEnvelopeV8(state, assetKey);
      const result = await deps.store.commit({
        kind: 'replace',
        json,
        assetKey,
        previousAssetKey: durableAssetKey,
        newBlob: bundle,
      });
      if (result.ok) {
        durableAssetKey = assetKey;
        lastCommittedJson = json;
      }
      if (ticket !== queueTicket || epoch !== readEpoch || disposed) {
        return;
      }
      if (!result.ok) {
        noteCommitFailure(result);
        return;
      }
      currentBundle = bundle;
      if (mode === 'autosave' && artworkStatus === 'ready') {
        notice = null;
        syncSnapshot();
      }
      recoverIfNeeded();
    });
  };

  const hydrateBundle = async (
    generation: number,
    state: MagicItemWorkbenchState,
    assetKey: string | null,
    rawJson: string,
    artwork: unknown,
  ) => {
    if (assetKey === null) {
      mode = 'autosave';
      settleHydration(
        generation,
        state,
        undefined,
        rawJson,
        null,
        null,
        null,
        null,
      );
      return;
    }
    const bundle = readArtworkBundle(artwork);
    if (!bundle) {
      degrade(generation, state, assetKey);
      return;
    }
    let dataUrl: string;
    try {
      dataUrl = await deps.blobToDataUrl(bundle.preview);
    } catch {
      if (isCurrent(generation)) {
        degrade(generation, state, assetKey);
      }
      return;
    }
    if (!isCurrent(generation)) {
      return;
    }
    const image = parseImageDataUrl(dataUrl);
    if (!image.ok) {
      degrade(generation, state, assetKey);
      return;
    }
    let decoded = false;
    try {
      decoded = await deps.decodeImageDataUrl(dataUrl);
    } catch {
      decoded = false;
    }
    if (!isCurrent(generation)) {
      return;
    }
    if (!decoded) {
      degrade(generation, state, assetKey);
      return;
    }
    let measured: { width: number; height: number } | null = null;
    try {
      measured = await measureImage(dataUrl);
    } catch {
      measured = null;
    }
    if (!isCurrent(generation)) {
      return;
    }
    if (!measured || !fitsDisplayBudget(measured.width, measured.height)) {
      degrade(generation, state, assetKey);
      return;
    }
    const file = fileFromArtworkSource(
      bundle,
      state.imageFileName,
      bundle.source.type || image.mimeType,
    );
    const logicalSize = {
      width: bundle.crop.width,
      height: bundle.crop.height,
    };
    mode = 'autosave';
    settleHydration(
      generation,
      { ...state, imagePreviewUrl: dataUrl },
      file,
      rawJson,
      assetKey,
      bundle,
      logicalSize,
      null,
    );
  };

  const hydrateStored = async (
    generation: number,
    record: WorkbenchStoredRecord,
    seen: Set<string> = new Set(),
  ) => {
    const parsed = parseWorkbenchStorageJson(record.json);
    if (!isCurrent(generation)) return;
    if (parsed.kind === 'v8') {
      await hydrateBundle(
        generation,
        parsed.state,
        parsed.assetKey,
        record.json,
        record.blob,
      );
      return;
    }
    if (seen.has(record.json)) {
      failClosed(generation, 'conflict');
      return;
    }
    seen.add(record.json);
    const result = await deps.store.commit({
      kind: 'reset',
      expectedJson: record.json,
      json: encodeWorkbenchEnvelopeV8(defaultMagicItemWorkbenchState, null),
      previousAssetKey: peekWorkbenchAssetKey(record.json) ?? null,
    });
    if (!isCurrent(generation)) return;
    if (!result.ok) {
      if (result.reason === 'conflict') {
        const reloaded = await deps.store.load();
        if (!isCurrent(generation)) return;
        if (!reloaded.ok) {
          failClosed(generation, reloaded.reason);
          return;
        }
        if (reloaded.record) {
          await hydrateStored(generation, reloaded.record, seen);
          return;
        }
        mode = 'autosave';
        settleHydration(
          generation,
          defaultMagicItemWorkbenchState,
          undefined,
          null,
          null,
          null,
          null,
          null,
        );
        return;
      }
      failClosed(generation, result.reason);
      return;
    }
    mode = 'autosave';
    settleHydration(
      generation,
      defaultMagicItemWorkbenchState,
      undefined,
      encodeWorkbenchEnvelopeV8(defaultMagicItemWorkbenchState, null),
      null,
      null,
      null,
      workbenchPersistenceCopy.reset,
    );
  };

  const loadAndHydrate = async (generation: number) => {
    const loaded = await deps.store.load();
    if (!isCurrent(generation)) {
      return;
    }
    if (!loaded.ok) {
      if (loaded.reason === 'blocked') {
        deps.store.close();
      }
      if (loaded.reason === 'corrupt') {
        degrade(generation, defaultMagicItemWorkbenchState);
        return;
      }
      failClosed(generation, loaded.reason);
      return;
    }
    if (loaded.record) {
      await hydrateStored(generation, loaded.record);
      return;
    }
    mode = 'autosave';
    settleHydration(
      generation,
      defaultMagicItemWorkbenchState,
      undefined,
      null,
      null,
      null,
      null,
      null,
    );
  };

  const applyArtworkFailure = (message?: string) => {
    if (mode !== 'frozen') {
      const lead = message?.trim() || workbenchPersistenceCopy.imageUnreadable;
      if (mode === 'recover' && recoveryNoticeBase) {
        notice = `${recoveryNoticeBase} ${lead}`;
      } else {
        notice = lead;
      }
    }
    artworkStatus = 'failed';
    artworkFile = undefined;
    artworkLogicalSize = null;
    currentBundle = null;
    latestState = withArtworkChoice(latestState, null);
    bumpDraft('reset');
    syncSnapshot();
    commitArtworkClear();
  };

  const beginArtworkRead = (file: File) => {
    readEpoch += 1;
    const epoch = readEpoch;
    invalidateQueue();
    artworkStatus = 'preparing';
    artworkFile = file;
    artworkLogicalSize = null;
    currentBundle = null;
    latestState = withArtworkChoice(latestState, null);
    bumpDraft('keep');
    syncSnapshot();
    const isCancelled = () => disposed || epoch !== readEpoch;
    void deps
      .readArtwork(file, isCancelled)
      .then(async (prepared) => {
        if (isCancelled()) {
          return;
        }
        let previewUrl: string;
        try {
          previewUrl = await deps.blobToDataUrl(prepared.previewBlob);
        } catch {
          if (!isCancelled()) {
            applyArtworkFailure();
          }
          return;
        }
        if (isCancelled()) {
          return;
        }
        const bundle = preparedArtworkBundle(prepared);
        const parsed = readArtworkBundle(bundle);
        if (!parsed) {
          applyArtworkFailure();
          return;
        }
        const nextState = withArtworkChoice(latestState, {
          imageFileName: file.name,
          imagePreviewUrl: previewUrl,
          resolvedImageAspectRatio: prepared.aspectRatio,
        });
        latestState = nextState;
        artworkStatus = 'ready';
        artworkFile = file;
        artworkLogicalSize = {
          width: prepared.crop.width,
          height: prepared.crop.height,
        };
        currentBundle = parsed;
        if (mode !== 'frozen') {
          notice = null;
        }
        bumpDraft('keep');
        syncSnapshot();
        const assetKey = createAssetKey();
        commitArtworkReplace(epoch, assetKey, parsed, nextState);
      })
      .catch((error: unknown) => {
        if (isCancelled() || isAbortError(error)) {
          return;
        }
        const limit = readArtworkLimitError(error);
        applyArtworkFailure(limit?.message);
      });
  };

  const session: WorkbenchPersistenceSession = {
    start() {
      if (started) {
        return;
      }
      started = true;
      const generation = hydrateGeneration;
      loadTimer = clock.setTimeout(() => {
        if (
          disposed ||
          generation !== hydrateGeneration ||
          phase !== 'loading'
        ) {
          return;
        }
        hydrateGeneration += 1;
        deps.store.abortActive();
        deps.store.close();
        failClosed(hydrateGeneration, 'timeout');
      }, loadTimeoutMs);
      void loadAndHydrate(generation)
        .catch(() => {
          if (
            !disposed &&
            generation === hydrateGeneration &&
            phase === 'loading'
          ) {
            failClosed(generation, 'unknown');
          }
        })
        .finally(() => {
          loadTimer?.cancel();
          loadTimer = null;
        });
    },

    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      hydrateGeneration += 1;
      readEpoch += 1;
      queueTicket += 1;
      cancelDebounce();
      loadTimer?.cancel();
      deps.store.abortActive();
      deps.store.close();
      listeners.clear();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return cachedSnapshot;
    },

    editItemDetails(details) {
      if (disposed || phase !== 'settled') {
        return;
      }
      latestState = withItemDetails(latestState, details);
      bumpDraft('keep');
      syncSnapshot();
      scheduleDebouncedSave();
    },

    editWorkbench(edit) {
      if (disposed || phase !== 'settled') {
        return;
      }
      latestState = editWorkbench(latestState, edit);
      bumpDraft('keep');
      syncSnapshot();
      scheduleDebouncedSave();
    },

    selectArtwork(file) {
      if (disposed || phase !== 'settled') {
        return;
      }
      const current = selectedFileFromArtwork(artworkStatus, artworkFile);
      if (Object.is(current, file) && artworkStatus !== 'failed') {
        return;
      }
      if (file === undefined) {
        readEpoch += 1;
        invalidateQueue();
        const restoreRecoveryNotice =
          mode === 'recover' && notice === null && recoveryNoticeBase !== null;
        artworkStatus = 'empty';
        artworkFile = undefined;
        artworkLogicalSize = null;
        currentBundle = null;
        latestState = withArtworkChoice(latestState, null);
        if (restoreRecoveryNotice) {
          notice = recoveryNoticeBase;
        }
        bumpDraft('keep');
        syncSnapshot();
        commitArtworkClear();
        return;
      }
      beginArtworkRead(file);
    },

    captureArtwork() {
      return currentBundle;
    },

    notifyStoreDisconnected() {
      if (disposed) {
        return;
      }
      hydrateGeneration += 1;
      deps.store.abortActive();
      if (phase === 'loading') {
        failClosed(hydrateGeneration, 'unavailable');
        return;
      }
      freeze('unavailable');
    },
  };

  return session;
}

export function createBrowserWorkbenchPersistenceSession(): WorkbenchPersistenceSession {
  let session: WorkbenchPersistenceSession | null = null;
  const artworkReadGate = createArtworkReadGate((file, isCancelled) =>
    readPreparedArtwork(file, { isCancelled }),
  );
  const store = createWorkbenchArtworkStore({
    onVersionChange() {
      session?.notifyStoreDisconnected();
    },
  });
  session = createWorkbenchPersistenceSession({
    store,
    readArtwork: (file, isCancelled) =>
      artworkReadGate.submit(file, isCancelled),
    blobToDataUrl: readBlobAsDataUrl,
    decodeImageDataUrl,
    measureImageDataUrl: async (dataUrl) =>
      await measureImageBlob(previewDataUrlToBlob(dataUrl)),
    warn(message) {
      console.warn(message);
    },
  });
  return session;
}
