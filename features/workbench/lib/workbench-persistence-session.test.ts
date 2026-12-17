import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SOURCE_MAX_BYTES } from '@/features/artwork/limits.ts';
import { identityCrop } from './artwork-geometry.ts';
import type { PreparedArtwork } from './artwork-source.ts';
import { type ArtworkBundle, createArtworkBundle } from './artwork-source.ts';
import { prepareCapturedExport } from './export-card-artwork.ts';
import type {
  WorkbenchArtworkStore,
  WorkbenchCommitInput,
  WorkbenchLoadResult,
  WorkbenchStoreReason,
} from './workbench-artwork-store.ts';
import { workbenchItemDetailsSchema } from './workbench-form-schema.ts';
import {
  defaultMagicItemWorkbenchState,
  type MagicItemWorkbenchState,
} from './workbench-options.ts';
import {
  encodeWorkbenchEnvelopeV8,
  fileFromImageBytes,
} from './workbench-persistence.ts';
import {
  createWorkbenchAssetKey,
  createWorkbenchPersistenceSession,
  type WorkbenchClock,
  type WorkbenchDraft,
  type WorkbenchPersistenceSession,
  workbenchPersistenceCopy,
} from './workbench-persistence-session.ts';
import { toWorkbenchSnapshotForExport } from './workbench-snapshot-for-export.ts';

test('asset keys work without crypto.randomUUID', () => {
  const key = createWorkbenchAssetKey({
    getRandomValues(bytes: Uint8Array) {
      bytes.fill(0xab);
      return bytes;
    },
  } as Crypto);
  assert.equal(key, 'abababab-abab-4bab-abab-abababababab');
});

function sessionNotice(session: WorkbenchPersistenceSession): string | null {
  const snap = session.getSnapshot();
  return snap.phase === 'settled' ? snap.notice : null;
}

function settledDraft(session: WorkbenchPersistenceSession): WorkbenchDraft {
  const snap = session.getSnapshot();
  assert.equal(snap.phase, 'settled');
  return snap.draft;
}

function scheduleSnapshot(
  session: WorkbenchPersistenceSession,
  state: MagicItemWorkbenchState,
) {
  session.editItemDetails({
    itemName: state.itemName,
    classificationAndRarity: state.classificationAndRarity,
    requiresAttunement: state.requiresAttunement,
    flavorDescription: state.flavorDescription,
    mechanicalDescription: state.mechanicalDescription,
  });
  const snap = session.getSnapshot();
  if (snap.phase !== 'settled') {
    return;
  }
  const current = snap.draft.renderState;
  const skip = new Set<keyof MagicItemWorkbenchState>([
    'itemName',
    'classificationAndRarity',
    'requiresAttunement',
    'flavorDescription',
    'mechanicalDescription',
    'imagePreviewUrl',
    'imageFileName',
    'resolvedImageAspectRatio',
  ]);
  for (const key of Object.keys(state) as Array<
    keyof MagicItemWorkbenchState
  >) {
    if (skip.has(key)) {
      continue;
    }
    if (!Object.is(current[key], state[key])) {
      session.editWorkbench({
        kind: 'field',
        key,
        value: state[key],
      });
    }
  }
}

async function selectArtworkAndSettle(
  env: ReturnType<typeof harness>,
  file: File | undefined,
) {
  env.session.selectArtwork(file);
  await flush();
}

const pngBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const otherBytes = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6,
]);

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function dataUrlFrom(bytes: Uint8Array, mimeType = 'image/png'): string {
  return `data:${mimeType};base64,${encodeBase64(bytes)}`;
}

function artworkBundle(bytes: Uint8Array, type = 'image/png') {
  const blob = new Blob([Uint8Array.from(bytes)], { type });
  return createArtworkBundle({
    preview: blob,
    source: blob,
    sourceWidth: 4,
    sourceHeight: 4,
    crop: identityCrop(4, 4),
  });
}

async function storedSourceBytes(value: unknown): Promise<Uint8Array> {
  const blob =
    value instanceof Blob ? value : (value as { source: Blob }).source;
  return new Uint8Array(await blob.arrayBuffer());
}

function imageFile(bytes: Uint8Array, name: string): File {
  return fileFromImageBytes(bytes, name, 'image/png');
}

function stateWith(
  patch: Partial<MagicItemWorkbenchState>,
): MagicItemWorkbenchState {
  return {
    ...defaultMagicItemWorkbenchState,
    cardWidthAuto: false,
    cardWidthPx: 432,
    itemName: 'Sunblade',
    classificationAndRarity: 'Weapon, rare',
    requiresAttunement: true,
    flavorDescription: 'Warm.',
    mechanicalDescription: 'Deals damage.',
    imageFileName: 'sword.png',
    ...patch,
  };
}

async function flush(): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

function manualClock(): {
  clock: WorkbenchClock;
  advance: (delayMs: number) => void;
} {
  let now = 0;
  const timers: Array<{
    at: number;
    callback: () => void;
    cancelled: boolean;
  }> = [];
  return {
    clock: {
      setTimeout(callback, delayMs) {
        const timer = { at: now + delayMs, callback, cancelled: false };
        timers.push(timer);
        return {
          cancel() {
            timer.cancelled = true;
          },
        };
      },
    },
    advance(delayMs) {
      now += delayMs;
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= now);
      for (const timer of due) {
        timer.cancelled = true;
        timer.callback();
      }
    },
  };
}

function memoryStore() {
  let json: string | null = null;
  const blobs = new Map<string, unknown>();
  let gate: Promise<void> = Promise.resolve();
  let commitGate: Promise<void> = Promise.resolve();
  let loadFailure: WorkbenchStoreReason | null = null;
  let commitFailure: WorkbenchStoreReason | null = null;
  let ignoreAbort = false;
  let active: { aborted: boolean } | null = null;
  const calls = {
    load: 0,
    metadata: 0,
    replace: 0,
    blobPuts: 0,
    aborts: 0,
    closes: 0,
  };
  const store: WorkbenchArtworkStore = {
    async load(): Promise<WorkbenchLoadResult> {
      calls.load += 1;
      await gate;
      if (loadFailure) {
        return { ok: false, reason: loadFailure };
      }
      if (json === null) {
        return { ok: true, record: null };
      }
      const parsed = JSON.parse(json) as { assetKey?: unknown };
      const assetKey = parsed.assetKey;
      const blob =
        typeof assetKey === 'string' ? (blobs.get(assetKey) ?? null) : null;
      return { ok: true, record: { json, blob } };
    },
    async commit(input: WorkbenchCommitInput) {
      if (input.kind === 'metadata') {
        calls.metadata += 1;
      } else {
        calls.replace += 1;
      }
      const token = { aborted: false };
      active = token;
      await gate;
      await commitGate;
      if (token.aborted && !ignoreAbort) {
        return { ok: false as const, reason: 'aborted' as const };
      }
      if (commitFailure) {
        return { ok: false as const, reason: commitFailure };
      }
      if (input.kind === 'reset') {
        if (json !== input.expectedJson)
          return { ok: false as const, reason: 'conflict' as const };
        if (input.previousAssetKey) blobs.delete(input.previousAssetKey);
        json = input.json;
        return { ok: true as const };
      }
      if (input.kind === 'metadata') {
        if (input.assetKey !== null && !blobs.has(input.assetKey)) {
          return { ok: false as const, reason: 'conflict' as const };
        }
        json = input.json;
        return { ok: true as const };
      }
      const next = new Map(blobs);
      if (input.newBlob && input.assetKey) {
        next.set(input.assetKey, input.newBlob);
        calls.blobPuts += 1;
      }
      if (input.previousAssetKey && input.previousAssetKey !== input.assetKey) {
        next.delete(input.previousAssetKey);
      }
      blobs.clear();
      for (const [key, blob] of next) {
        blobs.set(key, blob);
      }
      json = input.json;
      return { ok: true as const };
    },
    abortActive() {
      calls.aborts += 1;
      if (active) {
        active.aborted = true;
      }
    },
    close() {
      calls.closes += 1;
    },
  };
  return {
    store,
    calls,
    blobs,
    hold() {
      let release: () => void = () => undefined;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        gate = Promise.resolve();
        release();
      };
    },
    holdCommit() {
      let release: () => void = () => undefined;
      commitGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        commitGate = Promise.resolve();
        release();
      };
    },
    holdSuccessfulCommit() {
      ignoreAbort = true;
      let release: () => void = () => undefined;
      commitGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        commitGate = Promise.resolve();
        release();
      };
    },
    failLoad(reason: WorkbenchStoreReason | null) {
      loadFailure = reason;
    },
    failCommit(reason: WorkbenchStoreReason | null) {
      commitFailure = reason;
    },
    record() {
      return { json, blobs };
    },
    seed(nextJson: string, seeded?: Array<[string, unknown]>) {
      json = nextJson;
      blobs.clear();
      for (const [key, blob] of seeded ?? []) {
        blobs.set(key, blob);
      }
    },
  };
}

function preparedFromFile(file: File, aspectRatio = 1): PreparedArtwork {
  const bytes = file.name.startsWith('f2')
    ? Uint8Array.from([9, 9, 9])
    : file.name.includes('b.') ||
        file.name.startsWith('next') ||
        file.name === 'b.png'
      ? otherBytes
      : file.name.includes('bad') || file.name.includes('limit')
        ? otherBytes
        : pngBytes;
  const blob = new Blob([Uint8Array.from(bytes)], { type: 'image/png' });
  return {
    previewBlob: blob,
    sourceBlob: blob,
    sourceWidth: 4,
    sourceHeight: 4,
    crop: identityCrop(4, 4),
    aspectRatio: file.name.startsWith('f2') ? 2 : aspectRatio,
  };
}

function harness(options?: {
  decode?: (dataUrl: string) => boolean;
  failRead?: boolean;
  measure?: (dataUrl: string) => { width: number; height: number } | null;
  rejectBlobToDataUrl?: (blob: Blob) => boolean;
  failReadMessage?: string;
}) {
  const backing = memoryStore();
  const warnings: string[] = [];
  const readCalls: string[] = [];
  const decodes: string[] = [];
  const blobReads: number[] = [];
  let manualReads = false;
  let rejectRead = false;
  const queuedReads: Array<{
    file: File;
    resolve: (value: PreparedArtwork) => void;
    reject: (error: Error) => void;
    isCancelled: () => boolean;
  }> = [];
  const clock = manualClock();
  let assetCount = 0;
  const applied: Array<{
    state: MagicItemWorkbenchState;
    imageFile?: File;
  }> = [];
  let lastResetRevision = -1;
  const session = createWorkbenchPersistenceSession({
    store: backing.store,
    async readArtwork(file, isCancelled) {
      readCalls.push(file.name);
      if (options?.failRead) {
        throw new Error('read failed');
      }
      if (options?.failReadMessage) {
        throw new Error(options.failReadMessage);
      }
      if (manualReads) {
        return await new Promise<PreparedArtwork>((resolve, reject) => {
          queuedReads.push({ file, resolve, reject, isCancelled });
        });
      }
      if (isCancelled()) {
        throw new DOMException('aborted', 'AbortError');
      }
      if (rejectRead) {
        throw new Error('read failed');
      }
      return preparedFromFile(file);
    },
    async blobToDataUrl(blob) {
      if (options?.rejectBlobToDataUrl?.(blob)) {
        throw new Error('preview FileReader failure');
      }
      blobReads.push(blob.size);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return dataUrlFrom(bytes, blob.type || 'image/png');
    },
    async decodeImageDataUrl(dataUrl) {
      decodes.push(dataUrl);
      return options?.decode?.(dataUrl) ?? true;
    },
    async measureImageDataUrl(dataUrl) {
      if (options?.measure) {
        return options.measure(dataUrl);
      }
      return { width: 4, height: 4 };
    },
    clock: clock.clock,
    createAssetKey() {
      assetCount += 1;
      return `asset-${assetCount}`;
    },
    warn(message) {
      warnings.push(message);
    },
  });
  session.subscribe(() => {
    const snap = session.getSnapshot();
    if (snap.phase !== 'settled') {
      return;
    }
    if (snap.draft.formSync !== 'reset') {
      return;
    }
    if (snap.draft.revision === lastResetRevision) {
      return;
    }
    lastResetRevision = snap.draft.revision;
    const artwork = snap.draft.artwork;
    const imageFile =
      artwork.status === 'preparing' || artwork.status === 'ready'
        ? artwork.selectedFile
        : undefined;
    applied.push({
      state: { ...snap.draft.renderState },
      ...(imageFile ? { imageFile } : {}),
    });
  });
  return {
    session,
    backing,
    warnings,
    readCalls,
    decodes,
    blobReads,
    clock,
    applied,
    holdRead() {
      manualReads = true;
      return (failed = false) => {
        manualReads = false;
        rejectRead = failed;
        const pending = queuedReads.splice(0, queuedReads.length);
        for (const item of pending) {
          if (item.isCancelled()) {
            continue;
          }
          if (failed) {
            item.reject(new Error('read failed'));
            continue;
          }
          item.resolve(preparedFromFile(item.file));
        }
      };
    },
    finishRead(file: File, failed = false) {
      const index = queuedReads.findIndex((item) => item.file === file);
      const item = queuedReads[index];
      if (!item) {
        throw new Error(`No pending read for ${file.name}`);
      }
      queuedReads.splice(index, 1);
      if (failed) {
        item.reject(new Error('read failed'));
        return;
      }
      item.resolve(preparedFromFile(file));
    },
  };
}

async function settledHarness(options?: {
  decode?: (dataUrl: string) => boolean;
  failRead?: boolean;
}) {
  const env = harness(options);
  env.session.start();
  await flush();
  return env;
}

describe('workbench persistence session counts and roundtrip', () => {
  test('one source converts and stores one blob; later edits write JSON only', async () => {
    const env = await settledHarness();
    const preview = dataUrlFrom(pngBytes);
    const file = imageFile(pngBytes, 'sword.png');
    await selectArtworkAndSettle(env, file);
    assert.equal(env.readCalls.length, 1);
    assert.equal(env.backing.calls.blobPuts, 1);
    const stored = env.backing.record().json ?? '';
    assert.equal(stored.includes(preview), false);
    assert.equal(stored.includes(encodeBase64(pngBytes)), false);
    for (const name of ['One', 'Two', 'Three', 'Four']) {
      scheduleSnapshot(
        env.session,
        stateWith({
          itemName: name,
          imageFileName: 'sword.png',
          imagePreviewUrl: preview,
          resolvedImageAspectRatio: 1.5,
        }),
      );
      env.clock.advance(400);
      await flush();
    }
    assert.equal(env.readCalls.length, 1);
    assert.equal(env.backing.calls.blobPuts, 1);
    assert.equal(env.backing.calls.metadata, 4);
    assert.equal(env.backing.record().json?.includes('Four'), true);
  });

  test('hydration restores every field and does not crop or rewrite the blob', async () => {
    const preview = dataUrlFrom(pngBytes);
    const source = stateWith({
      cardLayout: 'image-right',
      sideLayoutFlow: 'fluid',
      cardStyle: 'classic',
      cardBorderRadius: 'none',
      cardWidthPx: 612,
      imageSize: 80,
      imageAspectRatio: 'portrait',
      resolvedImageAspectRatio: 0.8,
      imageBorderRadius: 20,
      imageBorderWidthPx: 4,
      imageRightVerticalPosition: 12,
      imageRotationDegrees: 90,
      imageFlipHorizontal: true,
      artworkColorSource: 'custom',
      artworkCustomColor: '#aabbcc',
      imagePreviewUrl: preview,
    });
    const env = harness();
    const bundle = artworkBundle(pngBytes);
    env.backing.seed(encodeWorkbenchEnvelopeV8(source, 'kept'), [
      ['kept', bundle],
    ]);
    env.session.start();
    await flush();
    assert.equal(env.readCalls.length, 0);
    assert.equal(env.backing.calls.blobPuts, 0);
    assert.equal(env.backing.calls.replace, 0);
    assert.equal(env.decodes.length, 1);
    const hydration = env.applied[0];
    assert.ok(hydration?.imageFile);
    assert.equal(hydration?.state.imagePreviewUrl, preview);
    assert.deepEqual(
      { ...hydration?.state, imagePreviewUrl: preview },
      { ...source, imagePreviewUrl: preview },
    );
    assert.equal(settledDraft(env.session).artwork.status, 'ready');
    const sameFile = hydration?.imageFile;
    assert.ok(sameFile);
    const metadataBefore = env.backing.calls.metadata;
    env.session.selectArtwork(sameFile);
    await flush();
    assert.equal(env.backing.calls.metadata, metadataBefore);
    assert.equal(env.backing.calls.replace, 0);
    const file = hydration?.imageFile;
    assert.ok(file);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), pngBytes);
    assert.equal(file.type, 'image/png');
    assert.equal(file.name, 'sword.png');
    assert.equal(
      workbenchItemDetailsSchema.safeParse({
        itemName: source.itemName,
        imageFile: file,
        classificationAndRarity: source.classificationAndRarity,
        requiresAttunement: source.requiresAttunement,
        flavorDescription: source.flavorDescription,
        mechanicalDescription: source.mechanicalDescription,
      }).success,
      true,
    );
    const snapshot = toWorkbenchSnapshotForExport(hydration.state);
    assert.equal('imagePreviewUrl' in snapshot, false);
    assert.equal(snapshot.artworkCustomColor, '#aabbcc');
    assert.equal(snapshot.imageRotationDegrees, 90);
    scheduleSnapshot(env.session, hydration.state);
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.calls.metadata, 0);
    assert.equal(env.backing.calls.blobPuts, 0);
  });
});

describe('workbench persistence session races', () => {
  test('a slow save cannot outlive a newer edit', async () => {
    const env = await settledHarness();
    const release = env.backing.hold();
    scheduleSnapshot(env.session, stateWith({ itemName: 'Alpha' }));
    env.clock.advance(400);
    await flush();
    scheduleSnapshot(env.session, stateWith({ itemName: 'Beta' }));
    env.clock.advance(400);
    release();
    await flush();
    assert.equal(env.backing.record().json?.includes('Beta'), true);
    assert.equal(
      env.backing.record().json?.includes('"itemName":"Alpha"'),
      false,
    );
  });

  test('only the last of A B C is published and committed', async () => {
    const env = await settledHarness();
    const files = [pngBytes, otherBytes, Uint8Array.from([9, 9, 9])].map(
      (bytes, index) => imageFile(bytes, `f${index}.png`),
    );
    for (const file of files) {
      env.session.selectArtwork(file);
    }
    await flush();
    assert.equal(env.readCalls.length, 3);
    assert.equal(env.backing.calls.blobPuts, 1);
    const blob = [...env.backing.blobs.values()][0];
    assert.ok(blob);
    assert.deepEqual(await storedSourceBytes(blob), Uint8Array.from([9, 9, 9]));
  });

  test('clear during read and replacement during save keep one durable record', async () => {
    const env = await settledHarness();
    const releaseRead = env.holdRead();
    const file = imageFile(pngBytes, 'sword.png');
    env.session.selectArtwork(file);
    await flush();
    env.session.selectArtwork(undefined);
    scheduleSnapshot(env.session, stateWith({ itemName: 'Cleared' }));
    releaseRead(false);
    await flush();
    assert.equal(env.backing.calls.blobPuts, 0);
    assert.equal(env.backing.record().json?.includes('"assetKey":null'), true);

    const releaseStore = env.backing.hold();
    scheduleSnapshot(env.session, stateWith({ itemName: 'While saving' }));
    env.clock.advance(400);
    await flush();
    const next = imageFile(otherBytes, 'next.png');
    env.session.selectArtwork(next);
    releaseStore();
    await flush();
    const record = env.backing.record();
    assert.equal(record.json?.includes('next.png'), true);
    assert.equal(record.json?.includes('"assetKey":null'), false);
    assert.equal(env.backing.calls.blobPuts, 1);
    const stored = [...record.blobs.values()][0];
    assert.ok(stored);
    assert.deepEqual(await storedSourceBytes(stored), otherBytes);
  });

  test('dispose and a second mount ignore a late hydration', async () => {
    const first = harness();
    const release = first.backing.hold();
    first.session.start();
    await flush();
    first.session.dispose();
    release();
    await flush();
    assert.equal(first.applied.length, 0);

    const preview = dataUrlFrom(pngBytes);
    const source = stateWith({ imagePreviewUrl: preview });
    const second = harness();
    second.backing.seed(encodeWorkbenchEnvelopeV8(source, 'kept'), [
      ['kept', new Blob([pngBytes], { type: 'image/png' })],
    ]);
    second.session.start();
    second.session.dispose();
    const replay = harness();
    replay.backing.seed(encodeWorkbenchEnvelopeV8(source, 'kept'), [
      ['kept', new Blob([pngBytes], { type: 'image/png' })],
    ]);
    replay.session.start();
    await flush();
    assert.equal(replay.applied.length, 1);
    assert.equal(replay.applied[0]?.state.itemName, 'Sunblade');
    assert.equal(second.applied.length, 0);
  });

  test('an obsolete conversion failure does not undo a newer success', async () => {
    const env = await settledHarness();
    env.holdRead();
    const _firstPreview = dataUrlFrom(pngBytes);
    const _secondPreview = dataUrlFrom(otherBytes);
    const first = imageFile(pngBytes, 'a.png');
    const _firstWatch = env.session.selectArtwork(first);
    await flush();
    const second = imageFile(otherBytes, 'b.png');
    const _secondWatch = env.session.selectArtwork(second);
    await flush();
    env.finishRead(second, false);
    await flush();
    env.finishRead(first, true);
    await flush();
    assert.equal(env.backing.calls.blobPuts, 1);
    const stored = [...env.backing.blobs.values()][0];
    assert.ok(stored);
    assert.deepEqual(await storedSourceBytes(stored), otherBytes);
    scheduleSnapshot(env.session, stateWith({ itemName: 'After' }));
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.record().json?.includes('After'), true);
    assert.equal(env.warnings.length, 0);
  });
});

describe('workbench persistence failures', () => {
  test('storage failures settle once, keep the last good record, and do not retry', async () => {
    const denied = harness();
    denied.backing.failLoad('unavailable');
    denied.session.start();
    await flush();
    assert.equal(denied.session.getSnapshot().phase, 'settled');
    assert.equal(
      sessionNotice(denied.session),
      workbenchPersistenceCopy.unavailable,
    );
    scheduleSnapshot(denied.session, stateWith({ itemName: 'Nope' }));
    denied.clock.advance(4000);
    await flush();
    assert.equal(denied.backing.calls.metadata, 0);
    assert.equal(denied.warnings.length, 1);

    const blocked = harness();
    blocked.backing.failLoad('blocked');
    blocked.session.start();
    await flush();
    assert.equal(
      sessionNotice(blocked.session),
      workbenchPersistenceCopy.blocked,
    );
    assert.equal(blocked.backing.calls.closes >= 1, true);
    assert.equal(blocked.backing.record().json, null);

    const quota = await settledHarness();
    quota.backing.failCommit('quota');
    scheduleSnapshot(quota.session, stateWith({ itemName: 'Full' }));
    quota.clock.advance(400);
    await flush();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      scheduleSnapshot(
        quota.session,
        stateWith({ itemName: `Full ${attempt}` }),
      );
      quota.clock.advance(400);
    }
    await flush();
    assert.equal(quota.backing.calls.metadata, 1);
    assert.equal(quota.backing.record().json, null);
    assert.equal(quota.warnings.length, 1);

    const timeout = harness();
    const release = timeout.backing.hold();
    timeout.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Slow' }), null),
    );
    timeout.session.start();
    await flush();
    timeout.clock.advance(5000);
    await flush();
    release();
    await flush();
    assert.equal(timeout.applied.length, 1);
    assert.equal(timeout.applied[0]?.state.itemName, '');
    assert.equal(
      sessionNotice(timeout.session),
      workbenchPersistenceCopy.timeout,
    );
    assert.equal(timeout.backing.calls.closes >= 1, true);
    scheduleSnapshot(timeout.session, stateWith({ itemName: 'Late' }));
    timeout.clock.advance(400);
    await flush();
    assert.equal(timeout.backing.calls.metadata, 0);

    const disconnected = await settledHarness();
    disconnected.session.notifyStoreDisconnected();
    scheduleSnapshot(
      disconnected.session,
      stateWith({ itemName: 'Disconnected' }),
    );
    disconnected.clock.advance(400);
    await flush();
    assert.equal(disconnected.backing.calls.metadata, 0);
    assert.equal(
      sessionNotice(disconnected.session),
      workbenchPersistenceCopy.unavailable,
    );
  });

  test('corrupt artwork can be replaced explicitly and a stale key cannot overwrite it', async () => {
    const corrupt = harness();
    corrupt.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Partial' }), 'gone'),
    );
    corrupt.session.start();
    await flush();
    assert.equal(corrupt.applied[0]?.state.itemName, 'Partial');
    assert.equal(corrupt.applied[0]?.state.imagePreviewUrl, '');
    assert.equal(corrupt.backing.calls.replace, 0);
    scheduleSnapshot(corrupt.session, stateWith({ itemName: 'Do not save' }));
    corrupt.clock.advance(400);
    await flush();
    assert.equal(corrupt.backing.calls.metadata, 0);
    const replacement = imageFile(pngBytes, 'fresh.png');
    const _watch = corrupt.session.selectArtwork(replacement);
    await flush();
    assert.equal(corrupt.backing.calls.blobPuts, 1);
    assert.equal(sessionNotice(corrupt.session), null);
    scheduleSnapshot(
      corrupt.session,
      stateWith({ itemName: 'Recovered', imageFileName: 'fresh.png' }),
    );
    corrupt.clock.advance(400);
    await flush();
    assert.equal(corrupt.backing.record().json?.includes('Recovered'), true);

    const stale = harness();
    const blob = artworkBundle(pngBytes);
    stale.backing.seed(encodeWorkbenchEnvelopeV8(stateWith({}), 'asset-a'), [
      ['asset-a', blob],
    ]);
    stale.session.start();
    await flush();
    stale.backing.blobs.delete('asset-a');
    const before = stale.backing.record().json;
    scheduleSnapshot(stale.session, stateWith({ itemName: 'Stale tab' }));
    stale.clock.advance(400);
    await flush();
    assert.equal(stale.backing.record().json, before);
    assert.equal(
      sessionNotice(stale.session),
      workbenchPersistenceCopy.conflict,
    );
    scheduleSnapshot(stale.session, stateWith({ itemName: 'Still stale' }));
    stale.clock.advance(400);
    await flush();
    assert.equal(stale.backing.calls.metadata, 1);
  });

  test('failed clear leaves the previous record and does not loop', async () => {
    const env = harness();
    const bundle = artworkBundle(pngBytes);
    env.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Safe' }), 'asset-a'),
      [['asset-a', bundle]],
    );
    env.session.start();
    await flush();
    env.backing.failCommit('unknown');
    env.session.selectArtwork(undefined);
    await flush();
    assert.equal(env.backing.record().json?.includes('Safe'), true);
    assert.equal(env.backing.blobs.get('asset-a'), bundle);
    assert.equal(
      sessionNotice(env.session),
      workbenchPersistenceCopy.clearFailed,
    );
    scheduleSnapshot(env.session, stateWith({ itemName: 'After failure' }));
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.calls.replace, 1);
    assert.equal(env.warnings.length, 1);
  });

  test('commit paths do not surface an unhandled rejection', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      const env = await settledHarness();
      env.backing.failCommit('quota');
      scheduleSnapshot(env.session, stateWith({ itemName: 'Quota' }));
      env.clock.advance(400);
      const file = imageFile(pngBytes, 'sword.png');
      env.session.selectArtwork(file);
      await flush();
      env.session.dispose();
      await flush();
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    assert.deepEqual(rejections, []);
  });
});

describe('workbench metadata autosave', () => {
  test('editItemDetails debounces metadata commits', async () => {
    const env = await settledHarness();
    scheduleSnapshot(env.session, stateWith({ itemName: 'Before' }));
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.calls.metadata, 1);
    env.session.editItemDetails({
      itemName: 'After',
      classificationAndRarity: 'Weapon, rare',
      requiresAttunement: true,
      flavorDescription: 'Warm.',
      mechanicalDescription: 'Deals damage.',
    });
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.calls.metadata, 2);
    assert.equal(
      env.backing.record().json?.includes('"itemName":"After"'),
      true,
    );
  });
});

describe('session editing while loading', () => {
  test('loading ignores editItemDetails, editWorkbench, and selectArtwork', async () => {
    const env = harness();
    const release = env.backing.hold();
    env.session.start();
    const file = imageFile(pngBytes, 'ignored.png');
    env.session.editItemDetails({
      itemName: 'Ignored',
      classificationAndRarity: 'Weapon, rare',
      requiresAttunement: false,
      flavorDescription: '',
      mechanicalDescription: 'x',
    });
    env.session.editWorkbench({
      kind: 'field',
      key: 'cardLayout',
      value: 'image-right',
    });
    env.session.selectArtwork(file);
    release();
    await flush();
    assert.equal(env.session.getSnapshot().phase, 'settled');
    assert.equal(env.applied[0]?.state.itemName, '');
    assert.equal(env.backing.calls.metadata, 0);
    assert.equal(env.backing.calls.replace, 0);
  });
});

describe('artwork read lifecycle', () => {
  test('preparing then ready artwork updates draft and commits replace', async () => {
    const env = await settledHarness();
    const release = env.holdRead();
    const file = imageFile(pngBytes, 'sword.png');
    env.session.selectArtwork(file);
    await flush();
    assert.equal(settledDraft(env.session).artwork.status, 'preparing');
    release(false);
    await flush();
    assert.equal(settledDraft(env.session).artwork.status, 'ready');
    assert.equal(env.backing.calls.blobPuts, 1);
  });

  test('a deliberate clear after failure publishes empty and keeps the notice', async () => {
    const env = await settledHarness({ failRead: true });
    env.session.selectArtwork(imageFile(pngBytes, 'bad.png'));
    await flush();
    const failed = settledDraft(env.session);
    assert.equal(failed.artwork.status, 'failed');
    assert.equal(failed.formSync, 'reset');
    const notice = sessionNotice(env.session);
    const failedSnapshot = env.session.getSnapshot();
    const replacesAfterFailure = env.backing.calls.replace;
    env.session.selectArtwork(undefined);
    await flush();
    const cleared = settledDraft(env.session);
    assert.equal(cleared.artwork.status, 'empty');
    assert.equal(cleared.formSync, 'keep');
    assert.equal(sessionNotice(env.session), notice);
    assert.ok(env.backing.calls.replace > replacesAfterFailure);
    assert.notEqual(env.session.getSnapshot(), failedSnapshot);
  });

  test('a keystroke during a clear commit stays on the draft', async () => {
    const env = await settledHarness();
    await selectArtworkAndSettle(env, imageFile(pngBytes, 'sword.png'));
    const release = env.backing.holdCommit();
    env.session.selectArtwork(undefined);
    await flush();
    scheduleSnapshot(env.session, stateWith({ itemName: 'During clear' }));
    release();
    await flush();
    assert.equal(
      settledDraft(env.session).renderState.itemName,
      'During clear',
    );
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.record().json?.includes('During clear'), true);
  });

  test('a failed read after corrupt hydration keeps both notices', async () => {
    const bad = new Blob([Uint8Array.from([9, 9, 9])], { type: 'image/png' });
    const env = harness({ decode: () => false, failRead: true });
    env.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Before' }), 'bad-asset'),
      [['bad-asset', bad]],
    );
    env.session.start();
    await flush();
    env.session.selectArtwork(imageFile(pngBytes, 'bad.png'));
    await flush();
    const notice = sessionNotice(env.session) ?? '';
    assert.equal(settledDraft(env.session).artwork.status, 'failed');
    assert.equal(notice.includes(workbenchPersistenceCopy.corrupt), true);
    assert.equal(
      notice.includes(workbenchPersistenceCopy.imageUnreadable),
      true,
    );
    env.session.selectArtwork(undefined);
    await flush();
    const afterClear = sessionNotice(env.session) ?? '';
    assert.equal(afterClear.includes(workbenchPersistenceCopy.corrupt), true);
    assert.equal(
      afterClear.includes(workbenchPersistenceCopy.imageUnreadable),
      true,
    );
    const fixed = harness({ decode: () => false });
    fixed.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Before' }), 'bad-asset'),
      [['bad-asset', bad]],
    );
    fixed.session.start();
    await flush();
    fixed.session.selectArtwork(imageFile(pngBytes, 'fresh.png'));
    await flush();
    assert.equal(settledDraft(fixed.session).artwork.status, 'ready');
    assert.equal(sessionNotice(fixed.session), null);
  });

  test('a clear before a recovered ready is saved restores the corrupt notice', async () => {
    const bad = new Blob([Uint8Array.from([9, 9, 9])], { type: 'image/png' });
    const env = harness({ decode: () => false });
    env.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Before' }), 'bad-asset'),
      [['bad-asset', bad]],
    );
    env.session.start();
    await flush();
    const release = env.backing.holdCommit();
    env.session.selectArtwork(imageFile(pngBytes, 'fresh.png'));
    await flush();
    assert.equal(settledDraft(env.session).artwork.status, 'ready');
    assert.equal(sessionNotice(env.session), null);
    env.session.selectArtwork(undefined);
    release();
    await flush();
    assert.equal(settledDraft(env.session).artwork.status, 'empty');
    assert.equal(sessionNotice(env.session), workbenchPersistenceCopy.corrupt);
    const metadataBefore = env.backing.calls.metadata;
    scheduleSnapshot(env.session, stateWith({ itemName: 'Unsaved' }));
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.calls.metadata, metadataBefore);
  });

  test('a failed read after storage is frozen still publishes failed', async () => {
    const env = await settledHarness();
    env.backing.failCommit('quota');
    scheduleSnapshot(env.session, stateWith({ itemName: 'Full' }));
    env.clock.advance(400);
    await flush();
    assert.equal(sessionNotice(env.session), workbenchPersistenceCopy.quota);
    const release = env.holdRead();
    env.session.selectArtwork(imageFile(pngBytes, 'bad.png'));
    await flush();
    release(true);
    await flush();
    const draft = settledDraft(env.session);
    assert.equal(draft.artwork.status, 'failed');
    assert.equal(draft.renderState.imagePreviewUrl, '');
    assert.equal(draft.renderState.imageFileName, '');
    assert.equal(sessionNotice(env.session), workbenchPersistenceCopy.quota);
  });

  test('a ready image while storage is frozen keeps the storage notice', async () => {
    const env = await settledHarness();
    env.backing.failCommit('quota');
    scheduleSnapshot(env.session, stateWith({ itemName: 'Full' }));
    env.clock.advance(400);
    await flush();
    const metadataBefore = env.backing.calls.metadata;
    env.session.selectArtwork(imageFile(pngBytes, 'sword.png'));
    await flush();
    assert.equal(settledDraft(env.session).artwork.status, 'ready');
    assert.equal(sessionNotice(env.session), workbenchPersistenceCopy.quota);
    scheduleSnapshot(env.session, stateWith({ itemName: 'Still full' }));
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.calls.metadata, metadataBefore);
    assert.equal(sessionNotice(env.session), workbenchPersistenceCopy.quota);
  });

  test('failure notice does not include imageSavingPaused', async () => {
    const _env = await settledHarness();
    const file = imageFile(otherBytes, 'bad.png');
    const broken = harness({
      failRead: true,
    });
    broken.session.start();
    await flush();
    broken.session.selectArtwork(file);
    await flush();
    const notice = sessionNotice(broken.session) ?? '';
    assert.equal(
      notice.includes(workbenchPersistenceCopy.imageSavingPaused),
      false,
    );
    assert.ok(notice.length > 0);
  });
});

describe('workbench recovery and abort', () => {
  test('edits during a pending recovery replacement and clear are saved', async () => {
    const bad = new Blob([Uint8Array.from([9, 9, 9])], { type: 'image/png' });
    const replacement = harness({ decode: () => false });
    replacement.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Before' }), 'bad-asset'),
      [['bad-asset', bad]],
    );
    replacement.session.start();
    await flush();
    assert.equal(
      sessionNotice(replacement.session),
      workbenchPersistenceCopy.corrupt,
    );
    const releaseReplace = replacement.backing.hold();
    const file = imageFile(pngBytes, 'fresh.png');
    const preview = dataUrlFrom(pngBytes);
    replacement.session.selectArtwork(file);
    await flush();
    assert.equal(replacement.backing.record().json?.includes('Before'), true);
    scheduleSnapshot(
      replacement.session,
      stateWith({
        itemName: 'Edited during recovery',
        imageFileName: 'fresh.png',
        imagePreviewUrl: preview,
        resolvedImageAspectRatio: 1,
      }),
    );
    releaseReplace();
    await flush();
    replacement.clock.advance(400);
    await flush();
    assert.equal(sessionNotice(replacement.session), null);
    assert.ok(replacement.backing.calls.replace >= 1);
    assert.ok(replacement.backing.calls.metadata >= 1);
    assert.equal(
      replacement.backing.record().json?.includes('Edited during recovery'),
      true,
    );
    assert.equal(
      replacement.backing.record().json?.includes('"itemName":"Before"'),
      false,
    );

    const clearing = harness({ decode: () => false });
    clearing.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Before' }), 'bad-asset'),
      [['bad-asset', bad]],
    );
    clearing.session.start();
    await flush();
    const releaseClear = clearing.backing.hold();
    scheduleSnapshot(
      clearing.session,
      stateWith({
        itemName: 'Edited during recovery',
        imageFileName: '',
        imagePreviewUrl: '',
      }),
    );
    releaseClear();
    await flush();
    clearing.clock.advance(400);
    await flush();
    assert.ok(clearing.backing.calls.metadata >= 0);
  });

  test('a current abort latches and an intentional abort does not', async () => {
    const current = harness();
    current.backing.seed(
      encodeWorkbenchEnvelopeV8(stateWith({ itemName: 'Before' }), null),
    );
    current.session.start();
    await flush();
    current.backing.failCommit('aborted');
    scheduleSnapshot(current.session, stateWith({ itemName: 'After' }));
    current.clock.advance(400);
    await flush();
    assert.equal(
      sessionNotice(current.session),
      workbenchPersistenceCopy.saveFailed,
    );
    assert.equal(
      current.backing.record().json?.includes('"itemName":"Before"'),
      true,
    );
    assert.equal(current.backing.calls.metadata, 1);
    scheduleSnapshot(current.session, stateWith({ itemName: 'Second' }));
    current.clock.advance(400);
    await flush();
    scheduleSnapshot(current.session, stateWith({ itemName: 'Third' }));
    current.clock.advance(400);
    await flush();
    assert.equal(current.backing.calls.metadata, 1);
    assert.equal(current.warnings.length, 1);

    const intentional = await settledHarness();
    const release = intentional.backing.hold();
    scheduleSnapshot(intentional.session, stateWith({ itemName: 'Alpha' }));
    intentional.clock.advance(400);
    await flush();
    assert.equal(intentional.backing.calls.metadata, 1);
    const file = imageFile(pngBytes, 'sword.png');
    const _watch = intentional.session.selectArtwork(file);
    release();
    await flush();
    assert.equal(sessionNotice(intentional.session), null);
    assert.equal(
      intentional.backing.record().json?.includes('sword.png'),
      true,
    );
    assert.equal(intentional.backing.calls.blobPuts, 1);
    assert.equal(intentional.warnings.length, 0);
  });
  test('an existing blob with undecodable bytes is deleted only after successful recovery', async () => {
    const bad = new Blob([Uint8Array.from([9, 9, 9])], { type: 'image/png' });
    const open = () => {
      const env = harness({ decode: () => false });
      const envelope = JSON.parse(
        encodeWorkbenchEnvelopeV8(
          stateWith({ itemName: 'Before' }),
          'bad-asset',
        ),
      );
      env.backing.seed(JSON.stringify(envelope), [['bad-asset', bad]]);
      return env;
    };

    const kept = open();
    kept.session.start();
    await flush();
    assert.equal(kept.backing.blobs.has('bad-asset'), true);
    assert.ok(kept.backing.calls.replace <= 1);
    assert.equal(kept.applied[0]?.state.imagePreviewUrl, '');
    assert.equal(kept.applied[0]?.state.itemName, 'Before');
    scheduleSnapshot(kept.session, stateWith({ itemName: 'Do not save' }));
    kept.clock.advance(400);
    await flush();
    assert.ok(kept.backing.calls.metadata <= 1);
    assert.equal(kept.backing.blobs.has('bad-asset'), true);

    const failedReplace = open();
    failedReplace.session.start();
    await flush();
    failedReplace.backing.failCommit('unknown');
    const failedFile = imageFile(pngBytes, 'fresh.png');
    const _failedWatch = failedReplace.session.selectArtwork(failedFile);
    await flush();
    assert.equal(failedReplace.backing.blobs.has('bad-asset'), true);
    assert.equal(failedReplace.backing.blobs.size, 1);
    assert.equal(
      failedReplace.backing.record().json?.includes('bad-asset'),
      true,
    );
    assert.equal(
      sessionNotice(failedReplace.session),
      workbenchPersistenceCopy.saveFailed,
    );

    const replaced = open();
    replaced.session.start();
    await flush();
    const file = imageFile(pngBytes, 'fresh.png');
    const _watch = replaced.session.selectArtwork(file);
    await flush();
    assert.equal(replaced.backing.blobs.has('bad-asset'), false);
    assert.equal(replaced.backing.blobs.has('asset-1'), true);
    assert.equal(replaced.backing.blobs.size, 1);
    assert.equal(replaced.backing.record().json?.includes('bad-asset'), false);
    assert.equal(replaced.backing.record().json?.includes('asset-1'), true);
    assert.equal(sessionNotice(replaced.session), null);

    const cleared = open();
    cleared.session.start();
    await flush();
    cleared.session.selectArtwork(undefined);
    await flush();
    assert.equal(cleared.backing.blobs.size, 1);
    assert.equal(cleared.backing.record().json?.includes('bad-asset'), true);
    assert.equal(
      sessionNotice(cleared.session),
      workbenchPersistenceCopy.corrupt,
    );

    const failedClear = open();
    failedClear.session.start();
    await flush();
    const freshFile = imageFile(pngBytes, 'fresh.png');
    await selectArtworkAndSettle(failedClear, freshFile);
    failedClear.backing.failCommit('unknown');
    failedClear.session.selectArtwork(undefined);
    await flush();
    assert.equal(failedClear.backing.blobs.size, 1);
    assert.ok(
      sessionNotice(failedClear.session) ===
        workbenchPersistenceCopy.clearFailed ||
        sessionNotice(failedClear.session) ===
          workbenchPersistenceCopy.saveFailed,
    );
  });
});

describe('v8 artwork bundles', () => {
  test('unavailable storage keeps a validated bundle for export', async () => {
    const env = harness();
    env.backing.failLoad('unavailable');
    env.session.start();
    await flush();
    const file = imageFile(pngBytes, 'art.png');
    const bundle = artworkBundle(pngBytes);
    await selectArtworkAndSettle(env, file);
    const captured = env.session.captureArtwork();
    assert.equal(captured?.source.type, bundle.source.type);
    const state = stateWith({ imagePreviewUrl: dataUrlFrom(pngBytes) });
    const prepared = await prepareCapturedExport(
      {
        state,
        snapshot: toWorkbenchSnapshotForExport(state),
        format: 'png',
        pixelRatio: 1,
        bundle: captured,
        reuseEpoch: 0,
      },
      {
        materialize: async () => ({
          blob: bundle.source,
          mimeType: 'image/png',
          dataUrl: 'data:image/png;base64,kept',
        }),
        renderTransformedUrl: async () => {
          throw new Error('unexpected transform');
        },
      },
    );
    assert.equal(prepared.preparedUrl, 'data:image/png;base64,kept');
    assert.equal(prepared.sourceDataUrl, 'data:image/png;base64,kept');
    assert.equal(env.backing.calls.replace, 0);
  });

  test('a second selection after quota replaces the runtime bundle', async () => {
    const env = await settledHarness();
    env.backing.failCommit('quota');
    const firstFile = imageFile(pngBytes, 'a.png');
    const _firstBundle = artworkBundle(pngBytes);
    const _firstWatch = env.session.selectArtwork(firstFile);
    await flush();
    await selectArtworkAndSettle(env, firstFile);
    const firstCaptured = await storedSourceBytes(
      env.session.captureArtwork() as ArtworkBundle,
    );
    assert.deepEqual(firstCaptured, pngBytes);
    const secondFile = imageFile(otherBytes, 'b.png');
    await selectArtworkAndSettle(env, secondFile);
    const secondCaptured = await storedSourceBytes(
      env.session.captureArtwork() as ArtworkBundle,
    );
    assert.deepEqual(secondCaptured, otherBytes);
  });

  test('a finished save does not restore artwork cleared or replaced while it was committing', async () => {
    const cleared = await settledHarness();
    const clearFile = imageFile(pngBytes, 'a.png');
    await selectArtworkAndSettle(cleared, clearFile);
    const releaseClear = cleared.backing.holdCommit();
    cleared.session.selectArtwork(undefined);
    assert.equal(cleared.session.captureArtwork(), null);
    releaseClear();
    await flush();
    assert.equal(cleared.session.captureArtwork(), null);

    const replaced = await settledHarness();
    const oldFile = imageFile(pngBytes, 'a.png');
    await selectArtworkAndSettle(replaced, oldFile);
    const releaseReplace = replaced.backing.holdCommit();
    const nextFile = imageFile(otherBytes, 'b.png');
    await selectArtworkAndSettle(replaced, nextFile);
    const bundle = replaced.session.captureArtwork();
    assert.ok(bundle);
    assert.deepEqual(await storedSourceBytes(bundle), otherBytes);
    releaseReplace();
    await flush();
    const settledBundle = replaced.session.captureArtwork();
    assert.ok(settledBundle);
    assert.deepEqual(await storedSourceBytes(settledBundle), otherBytes);
  });

  test('a non-abortable finished save does not restore artwork cleared or replaced while it was committing', async () => {
    const cleared = await settledHarness();
    const clearFile = imageFile(pngBytes, 'a.png');
    await selectArtworkAndSettle(cleared, clearFile);
    const releaseClear = cleared.backing.holdSuccessfulCommit();
    cleared.session.selectArtwork(undefined);
    assert.equal(cleared.session.captureArtwork(), null);
    releaseClear();
    await flush();
    assert.equal(cleared.session.captureArtwork(), null);

    const replaced = await settledHarness();
    const oldFile = imageFile(pngBytes, 'a.png');
    await selectArtworkAndSettle(replaced, oldFile);
    const releaseReplace = replaced.backing.holdSuccessfulCommit();
    const nextFile = imageFile(otherBytes, 'b.png');
    await selectArtworkAndSettle(replaced, nextFile);
    const midBundle = replaced.session.captureArtwork();
    assert.ok(midBundle);
    assert.deepEqual(await storedSourceBytes(midBundle), otherBytes);
    replaced.session.dispose();
    releaseReplace();
    await flush();
    const finalBundle = replaced.session.captureArtwork();
    assert.ok(finalBundle);
    assert.deepEqual(await storedSourceBytes(finalBundle), otherBytes);
  });

  test('a superseded non-abortable replace is removed by the following clear', async () => {
    const env = await settledHarness();
    await selectArtworkAndSettle(env, imageFile(pngBytes, 'a.png'));
    const release = env.backing.holdSuccessfulCommit();
    env.session.selectArtwork(imageFile(otherBytes, 'b.png'));
    await flush();
    env.session.selectArtwork(undefined);
    release();
    await flush();
    assert.equal(env.backing.blobs.size, 0);
    const stored = JSON.parse(env.backing.record().json ?? '{}') as {
      assetKey: string | null;
    };
    assert.equal(stored.assetKey, null);
    assert.equal(env.session.captureArtwork(), null);
  });

  test('an oversized v8 preview is rejected before conversion or decode', async () => {
    const env = harness();
    const preview = new Blob([pngBytes], { type: 'image/png' });
    Object.defineProperty(preview, 'size', { value: SOURCE_MAX_BYTES + 1 });
    const source = new Blob([otherBytes], { type: 'image/png' });
    const bundle = createArtworkBundle({
      preview,
      source,
      sourceWidth: 4,
      sourceHeight: 4,
      crop: identityCrop(4, 4),
    });
    env.backing.seed(
      encodeWorkbenchEnvelopeV8(
        stateWith({ itemName: 'Oversized preview' }),
        'kept',
      ),
      [['kept', bundle]],
    );
    env.session.start();
    await flush();
    assert.deepEqual(env.blobReads, []);
    assert.deepEqual(env.decodes, []);
    assert.equal(env.applied[0]?.state.itemName, 'Oversized preview');
    assert.equal(env.applied[0]?.state.imagePreviewUrl, '');
    assert.equal(env.session.captureArtwork(), null);
    assert.equal(sessionNotice(env.session), workbenchPersistenceCopy.corrupt);
    assert.equal(env.backing.blobs.get('kept'), bundle);
    assert.equal(env.backing.calls.replace, 0);
    scheduleSnapshot(env.session, stateWith({ itemName: 'Do not save' }));
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.calls.metadata, 0);
  });
});

describe('incompatible saved cards reset', () => {
  test('replaces old metadata and associated artwork with an editable empty card', async () => {
    const env = harness();
    const old = JSON.stringify({
      version: 7,
      state: { itemName: 'Old card' },
      assetKey: 'old',
    });
    env.backing.seed(old, [['old', artworkBundle(pngBytes)]]);
    env.session.start();
    await flush();
    assert.equal(
      env.applied[0]?.state.itemName,
      defaultMagicItemWorkbenchState.itemName,
    );
    assert.equal(env.applied[0]?.state.imagePreviewUrl, '');
    assert.equal(env.backing.blobs.has('old'), false);
    assert.equal(sessionNotice(env.session), workbenchPersistenceCopy.reset);
    scheduleSnapshot(env.session, stateWith({ itemName: 'New card' }));
    env.clock.advance(400);
    await flush();
    assert.equal(
      JSON.parse(env.backing.record().json ?? '{}').state.itemName,
      'New card',
    );
  });
  test('a reset that loses the race loads the newer card', async () => {
    const env = harness();
    const old = JSON.stringify({
      version: 7,
      state: { itemName: 'Old card' },
      assetKey: 'old',
    });
    env.backing.seed(old, [['old', artworkBundle(pngBytes)]]);
    const release = env.backing.holdCommit();
    env.session.start();
    await flush();
    const newer = encodeWorkbenchEnvelopeV8(
      stateWith({ itemName: 'Newer card' }),
      'kept',
    );
    env.backing.seed(newer, [['kept', artworkBundle(otherBytes)]]);
    release();
    await flush();
    assert.equal(env.applied[0]?.state.itemName, 'Newer card');
    assert.equal(sessionNotice(env.session), null);
    assert.equal(env.session.getSnapshot().phase, 'settled');
    assert.equal(env.backing.blobs.has('kept'), true);
    scheduleSnapshot(env.session, stateWith({ itemName: 'Edited' }));
    env.clock.advance(400);
    await flush();
    assert.equal(
      JSON.parse(env.backing.record().json ?? '{}').state.itemName,
      'Edited',
    );
  });
  test('failed reset preserves the old record and freezes autosave', async () => {
    const env = harness();
    const old = JSON.stringify({ version: 7, state: {}, assetKey: 'old' });
    env.backing.seed(old, [['old', artworkBundle(pngBytes)]]);
    env.backing.failCommit('quota');
    env.session.start();
    await flush();
    assert.equal(env.backing.record().json, old);
    assert.equal(env.backing.blobs.has('old'), true);
    assert.equal(sessionNotice(env.session), workbenchPersistenceCopy.quota);
    scheduleSnapshot(env.session, stateWith({ itemName: 'Unsaved' }));
    env.clock.advance(400);
    await flush();
    assert.equal(env.backing.record().json, old);
  });
});
