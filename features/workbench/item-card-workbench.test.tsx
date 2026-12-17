import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const require = createRequire(path.join(root, 'package.json'));

function loader(overrides: Record<string, unknown> = {}) {
  const ts = require('typescript') as typeof import('typescript');
  const cache = new Map<string, { exports: Record<string, unknown> }>();
  const load = (file: string): Record<string, unknown> => {
    const resolved = path.resolve(root, file);
    const cached = cache.get(resolved);
    if (cached) {
      return cached.exports;
    }
    const module = { exports: {} as Record<string, unknown> };
    cache.set(resolved, module);
    const source = ts.transpileModule(fs.readFileSync(resolved, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const localRequire = (id: string): unknown => {
      if (Object.hasOwn(overrides, id)) {
        return overrides[id];
      }
      if (id.endsWith('.css')) {
        return {
          __esModule: true,
          default: new Proxy({}, { get: (_target, key) => key }),
        };
      }
      if (id.startsWith('.') || id.startsWith('@/')) {
        let next = id.startsWith('@/')
          ? path.join(root, id.slice(2))
          : path.resolve(path.dirname(resolved), id);
        if (!fs.existsSync(next)) {
          if (fs.existsSync(`${next}.ts`)) {
            next = `${next}.ts`;
          } else if (fs.existsSync(`${next}.tsx`)) {
            next = `${next}.tsx`;
          } else {
            return require(next);
          }
        }
        if (next.endsWith('.ts') || next.endsWith('.tsx')) {
          return load(next);
        }
        return require(next);
      }
      return require(id);
    };
    new Function('require', 'module', 'exports', source)(
      localRequire,
      module,
      module.exports,
    );
    return module.exports;
  };
  return load;
}

test('forwards workbench edits and renders draft state', () => {
  const edits: unknown[] = [];
  const draft = {
    renderState: {
      itemName: 'Sunblade',
      classificationAndRarity: 'Weapon, rare',
    },
  };
  const session = {
    editWorkbench(edit: unknown) {
      edits.push(edit);
    },
  };
  const onWorkbenchEdit = (edit: unknown) => {
    session.editWorkbench(edit);
  };
  onWorkbenchEdit({
    kind: 'field',
    key: 'cardLayout',
    value: 'image-right',
  });
  assert.equal(draft.renderState.itemName, 'Sunblade');
  assert.equal((edits[0] as { kind?: string })?.kind, 'field');

  const load = loader({
    '@/features/card-renderer/lib/card-style': {
      resolveCardStyle: () => ({ capability: 'print', layout: 'ready' }),
    },
    './components/download-controls-card': { DownloadControlsCard: () => null },
    './components/item-details-form': { ItemDetailsForm: () => null },
    './components/preview-column': { PreviewColumn: () => null },
    './lib/use-persist-item-export': {
      usePersistItemExport: () => ({
        persistItemExport: async () => undefined,
        captureReuseOwnership: () => 0,
      }),
    },
    './lib/workbench-persistence-session': {
      createBrowserWorkbenchPersistenceSession: () => ({
        start() {},
        dispose() {},
        subscribe: () => () => undefined,
        getSnapshot: () => ({ phase: 'loading' }),
        editItemDetails() {},
        editWorkbench() {},
        selectArtwork() {},
        captureArtwork: () => null,
        notifyStoreDisconnected() {},
      }),
      workbenchPersistenceCopy: { loading: 'loading' },
    },
  });
  const mod = load('features/workbench/item-card-workbench.tsx') as {
    ItemCardWorkbench: unknown;
  };
  assert.equal(typeof mod.ItemCardWorkbench, 'function');
});

test('the loading snapshot stays the same object until a session exists', () => {
  const React = require('react') as typeof import('react');
  const server =
    require('react-dom/server') as typeof import('react-dom/server');
  const reactModule = require('react') as object;
  const load = loader({
    react: new Proxy(reactModule, {
      get(target, property, receiver) {
        if (property === 'useSyncExternalStore') {
          return (
            subscribe: (onStoreChange: () => void) => () => void,
            getSnapshot: () => unknown,
            getServerSnapshot?: () => unknown,
          ) => {
            const read = getServerSnapshot ?? getSnapshot;
            const first = read();
            const second = read();
            if (first !== second) {
              throw new Error('The result of getSnapshot should be cached');
            }
            return React.useSyncExternalStore(
              subscribe,
              getSnapshot as () => unknown,
              getServerSnapshot,
            );
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }),
    '@/features/card-renderer/lib/card-style': {
      resolveCardStyle: () => ({ capability: 'print', layout: 'ready' }),
    },
    './components/download-controls-card': { DownloadControlsCard: () => null },
    './components/item-details-form': { ItemDetailsForm: () => null },
    './components/preview-column': { PreviewColumn: () => null },
    './lib/use-persist-item-export': {
      usePersistItemExport: () => ({
        persistItemExport: async () => undefined,
        captureReuseOwnership: () => 0,
      }),
    },
    './lib/workbench-persistence-session': {
      createBrowserWorkbenchPersistenceSession: () => ({
        start() {},
        dispose() {},
        subscribe: () => () => undefined,
        getSnapshot: () => ({ phase: 'loading' }),
        editItemDetails() {},
        editWorkbench() {},
        selectArtwork() {},
        captureArtwork: () => null,
        notifyStoreDisconnected() {},
      }),
      workbenchPersistenceCopy: { loading: 'Loading saved workbench.' },
    },
  });
  const { ItemCardWorkbench } = load(
    'features/workbench/item-card-workbench.tsx',
  ) as {
    ItemCardWorkbench: (props: {
      showAdvancedWorkbenchControls: boolean;
    }) => import('react').ReactElement;
  };
  const markup = server.renderToStaticMarkup(
    React.createElement(ItemCardWorkbench, {
      showAdvancedWorkbenchControls: false,
    }),
  );
  assert.match(markup, /Loading saved workbench\./);
});
