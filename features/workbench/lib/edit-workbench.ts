import {
  type CardLayoutOption,
  getDefaultCardWidthPx,
  type SideLayoutFlowOption,
} from '@/features/card-renderer/lib/card-renderer-options';
import {
  applyImageFrame,
  type ImageFramePresetValue,
  normalizeWorkbenchStateForStyle,
} from '@/features/card-renderer/lib/card-style';
import { defaultImageRightVerticalPosition } from '@/features/card-renderer/lib/image-right-artwork-placement';
import type { MagicItemWorkbenchState } from './workbench-options';

export type WorkbenchEditHandler = (edit: WorkbenchEdit) => void;

export type WorkbenchEdit =
  | {
      kind: 'field';
      key: keyof MagicItemWorkbenchState;
      value: MagicItemWorkbenchState[keyof MagicItemWorkbenchState];
    }
  | { kind: 'quick-layout'; value: 'stacked' | 'compact' }
  | { kind: 'card-width-px'; value: number }
  | { kind: 'artwork-custom-color'; value: string }
  | { kind: 'image-frame'; value: ImageFramePresetValue };

function applyImageRightVerticalPositionForFlow(
  state: MagicItemWorkbenchState,
  flow: SideLayoutFlowOption,
  classificationAndRarity: string,
): void {
  state.imageRightVerticalPosition = defaultImageRightVerticalPosition(
    flow,
    classificationAndRarity,
  );
}

function withCardLayout(
  state: MagicItemWorkbenchState,
  nextLayout: CardLayoutOption,
): MagicItemWorkbenchState {
  const priorFlow = state.sideLayoutFlow;
  const next = { ...state, cardLayout: nextLayout };
  next.cardWidthPx = getDefaultCardWidthPx(nextLayout);
  if (nextLayout === 'vertical') {
    next.sideLayoutFlow = 'fixed';
  } else if (nextLayout === 'image-right') {
    applyImageRightVerticalPositionForFlow(
      next,
      priorFlow,
      next.classificationAndRarity,
    );
  }
  return next;
}

function withSideLayoutFlow(
  state: MagicItemWorkbenchState,
  flow: SideLayoutFlowOption,
): MagicItemWorkbenchState {
  const next = { ...state, sideLayoutFlow: flow };
  if (next.cardLayout === 'image-right') {
    applyImageRightVerticalPositionForFlow(
      next,
      flow,
      next.classificationAndRarity,
    );
  }
  return next;
}

function applyFieldEdit(
  base: MagicItemWorkbenchState,
  edit: Extract<WorkbenchEdit, { kind: 'field' }>,
): MagicItemWorkbenchState {
  const { key, value } = edit;
  if (key === 'cardLayout') {
    return withCardLayout(base, value as CardLayoutOption);
  }
  if (key === 'sideLayoutFlow') {
    return withSideLayoutFlow(base, value as SideLayoutFlowOption);
  }
  if (key === 'cardWidthAuto') {
    const next = { ...base, cardWidthAuto: value as boolean };
    if (next.cardWidthAuto) {
      next.cardWidthPx = getDefaultCardWidthPx(next.cardLayout);
    }
    return next;
  }
  return { ...base, [key]: value };
}

export function editWorkbench(
  state: MagicItemWorkbenchState,
  edit: WorkbenchEdit,
): MagicItemWorkbenchState {
  let next: MagicItemWorkbenchState;

  switch (edit.kind) {
    case 'field':
      next = applyFieldEdit(state, edit);
      break;
    case 'quick-layout':
      if (edit.value === 'stacked') {
        next = withCardLayout(state, 'vertical');
      } else {
        next = withSideLayoutFlow(
          withCardLayout(state, 'image-right'),
          'fluid',
        );
      }
      break;
    case 'card-width-px':
      next = {
        ...state,
        cardWidthAuto: false,
        cardWidthPx: edit.value,
      };
      break;
    case 'artwork-custom-color':
      next = {
        ...state,
        artworkCustomColor: edit.value,
        artworkColorSource: 'custom',
      };
      break;
    case 'image-frame':
      next = applyImageFrame(state, edit.value);
      break;
  }

  return normalizeWorkbenchStateForStyle(next);
}
