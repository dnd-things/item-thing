'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useForm } from 'react-hook-form';
import { resolveCardStyle } from '@/features/card-renderer/lib/card-style';
import {
  DownloadControlsCard,
  type ItemExportCompletePayload,
} from './components/download-controls-card';
import { ItemDetailsForm } from './components/item-details-form';
import { PreviewColumn } from './components/preview-column';
import type { WorkbenchEdit } from './lib/edit-workbench';
import type { CapturedCardExport } from './lib/export-card-artwork';
import { usePersistItemExport } from './lib/use-persist-item-export';
import {
  type WorkbenchItemDetailsFormValues,
  workbenchItemDetailsSchema,
} from './lib/workbench-form-schema';
import { defaultMagicItemWorkbenchState } from './lib/workbench-options';
import {
  createBrowserWorkbenchPersistenceSession,
  type WorkbenchDraftArtwork,
  type WorkbenchPersistenceSession,
  type WorkbenchSessionSnapshot,
  workbenchPersistenceCopy,
} from './lib/workbench-persistence-session';
import { toWorkbenchSnapshotForExport } from './lib/workbench-snapshot-for-export';

const formDefaultValues: WorkbenchItemDetailsFormValues = {
  itemName: defaultMagicItemWorkbenchState.itemName,
  imageFile: undefined,
  classificationAndRarity:
    defaultMagicItemWorkbenchState.classificationAndRarity,
  requiresAttunement: defaultMagicItemWorkbenchState.requiresAttunement,
  flavorDescription: defaultMagicItemWorkbenchState.flavorDescription,
  mechanicalDescription: defaultMagicItemWorkbenchState.mechanicalDescription,
};

const loadingSessionSnapshot: WorkbenchSessionSnapshot = { phase: 'loading' };

const detailFieldKeys = [
  'itemName',
  'classificationAndRarity',
  'requiresAttunement',
  'flavorDescription',
  'mechanicalDescription',
] as const satisfies ReadonlyArray<keyof WorkbenchItemDetailsFormValues>;

function imageFileFromArtwork(
  artwork: WorkbenchDraftArtwork,
): File | undefined {
  switch (artwork.status) {
    case 'preparing':
    case 'ready':
      return artwork.selectedFile;
    case 'empty':
    case 'failed':
      return undefined;
  }
}

interface ItemCardWorkbenchProps {
  showAdvancedWorkbenchControls: boolean;
}

export function ItemCardWorkbench({
  showAdvancedWorkbenchControls,
}: ItemCardWorkbenchProps) {
  const sessionRef = useRef<WorkbenchPersistenceSession | null>(null);
  const externalListenersRef = useRef(new Set<() => void>());
  const appliedRevisionRef = useRef(-1);
  const [editorMounted, setEditorMounted] = useState(false);

  const subscribe = useCallback((onStoreChange: () => void) => {
    externalListenersRef.current.add(onStoreChange);
    const session = sessionRef.current;
    const unsubscribeSession = session?.subscribe(onStoreChange);
    return () => {
      externalListenersRef.current.delete(onStoreChange);
      unsubscribeSession?.();
    };
  }, []);

  const getSnapshot = useCallback((): WorkbenchSessionSnapshot => {
    return sessionRef.current?.getSnapshot() ?? loadingSessionSnapshot;
  }, []);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const previewUrl =
    snapshot.phase === 'settled'
      ? snapshot.draft.renderState.imagePreviewUrl
      : '';
  const { persistItemExport, captureReuseOwnership } =
    usePersistItemExport(previewUrl);
  const cardRef = useRef<HTMLDivElement>(null);

  const form = useForm<WorkbenchItemDetailsFormValues>({
    resolver: zodResolver(workbenchItemDetailsSchema),
    defaultValues: formDefaultValues,
  });

  useEffect(() => {
    let cancelled = false;
    const session = createBrowserWorkbenchPersistenceSession();
    sessionRef.current = session;
    const unsubscribe = session.subscribe(() => {
      if (cancelled) {
        return;
      }
      for (const listener of externalListenersRef.current) {
        listener();
      }
    });
    session.start();
    return () => {
      cancelled = true;
      unsubscribe();
      session.dispose();
      if (sessionRef.current === session) {
        sessionRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (snapshot.phase !== 'settled') {
      return;
    }
    const { draft } = snapshot;
    if (draft.revision === appliedRevisionRef.current) {
      return;
    }
    if (draft.formSync === 'reset') {
      const current = form.getValues();
      const nextImageFile = imageFileFromArtwork(draft.artwork);
      for (const key of detailFieldKeys) {
        const nextValue = draft.renderState[key];
        if (!Object.is(current[key], nextValue)) {
          form.setValue(key, nextValue, { shouldDirty: false });
        }
      }
      if (!Object.is(current.imageFile, nextImageFile)) {
        form.setValue('imageFile', nextImageFile, { shouldDirty: false });
      }
    }
    appliedRevisionRef.current = draft.revision;
    setEditorMounted(true);
  }, [form, snapshot]);

  useEffect(() => {
    if (!editorMounted) {
      return;
    }
    const subscription = form.watch((values, { name }) => {
      if (name === 'imageFile') {
        return;
      }
      const session = sessionRef.current;
      if (!session) {
        return;
      }
      session.editItemDetails({
        itemName: values.itemName ?? '',
        classificationAndRarity: values.classificationAndRarity ?? '',
        requiresAttunement: values.requiresAttunement ?? false,
        flavorDescription: values.flavorDescription ?? '',
        mechanicalDescription: values.mechanicalDescription ?? '',
      });
    });
    return () => subscription.unsubscribe();
  }, [editorMounted, form]);

  const onArtworkSelected = useCallback((file: File | undefined) => {
    sessionRef.current?.selectArtwork(file);
  }, []);

  const onWorkbenchEdit = useCallback((edit: WorkbenchEdit) => {
    sessionRef.current?.editWorkbench(edit);
  }, []);

  const renderState =
    snapshot.phase === 'settled'
      ? snapshot.draft.renderState
      : defaultMagicItemWorkbenchState;
  const artwork =
    snapshot.phase === 'settled'
      ? snapshot.draft.artwork
      : { status: 'empty' as const };
  const persistenceMessage =
    snapshot.phase === 'settled' ? snapshot.notice : null;

  const layoutPending =
    resolveCardStyle(renderState.cardStyle).layout === 'pending';
  const canDownload =
    snapshot.phase === 'settled' &&
    artwork.status !== 'preparing' &&
    !layoutPending;

  const handleBeforeDownload = useCallback(async () => {
    return await form.trigger();
  }, [form]);

  const captureExport = useCallback(
    (input: {
      format: 'png' | 'jpg';
      pixelRatio: 1 | 2;
    }): CapturedCardExport => {
      const snap = sessionRef.current?.getSnapshot();
      const state =
        snap?.phase === 'settled'
          ? snap.draft.renderState
          : defaultMagicItemWorkbenchState;
      return {
        state,
        snapshot: toWorkbenchSnapshotForExport(state),
        format: input.format,
        pixelRatio: input.pixelRatio,
        bundle: sessionRef.current?.captureArtwork() ?? null,
        reuseEpoch: captureReuseOwnership(),
      };
    },
    [captureReuseOwnership],
  );

  const handleExportComplete = useCallback(
    (payload: ItemExportCompletePayload) => {
      void persistItemExport({
        workbenchSnapshot: payload.workbenchSnapshot,
        sourceImagePreviewDataUrl: payload.sourceImagePreviewDataUrl,
        exportFormat: payload.exportFormat,
        exportPixelRatio: payload.exportPixelRatio,
        reuseEpoch: payload.reuseEpoch,
      }).catch((error: unknown) => {
        console.error('Failed to persist export to Convex', error);
      });
    },
    [persistItemExport],
  );

  const artworkLogical =
    artwork.status === 'ready' ? artwork.logicalSize : null;

  if (!editorMounted) {
    return (
      <div className="flex w-full flex-col gap-6">
        <p
          role="status"
          aria-live="polite"
          aria-busy="true"
          className="text-sm text-muted-foreground"
        >
          {workbenchPersistenceCopy.loading}
        </p>
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-6">
      {persistenceMessage ? (
        <p
          role="status"
          aria-live="polite"
          className="text-sm text-muted-foreground"
        >
          {persistenceMessage}
        </p>
      ) : null}
      <div className="grid auto-rows-fr gap-6 xl:grid-cols-[minmax(340px,2fr)_3fr]">
        <div data-print-hide className="animate-entrance">
          <ItemDetailsForm
            control={form.control}
            formErrors={form.formState.errors}
            trigger={form.trigger}
            onArtworkSelected={onArtworkSelected}
          />
        </div>
        <div className="animate-entrance animate-entrance-delay-1">
          <PreviewColumn
            cardRef={cardRef}
            showAdvancedWorkbenchControls={showAdvancedWorkbenchControls}
            workbenchState={renderState}
            onWorkbenchEdit={onWorkbenchEdit}
            {...(artworkLogical
              ? {
                  artworkLogicalWidth: artworkLogical.width,
                  artworkLogicalHeight: artworkLogical.height,
                }
              : {})}
          />
        </div>
      </div>

      <div
        data-print-hide
        className="animate-entrance animate-entrance-delay-2"
      >
        <DownloadControlsCard
          cardRef={cardRef}
          getItemName={() => form.getValues('itemName')}
          disabled={!canDownload}
          onBeforeDownload={handleBeforeDownload}
          captureExport={captureExport}
          onExportComplete={handleExportComplete}
        />
      </div>
    </div>
  );
}
