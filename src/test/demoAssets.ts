import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Repo root (this helper lives two levels under it). */
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * TEST-DEMO-SRC stage 1: templates/assets is the single source of truth for
 * the demo corpus (2026-11-29 user order: tests may read the demo directly).
 * Migrated tests take their file paths from here instead of the
 * tests/fixtures/kbengine-demo-assets mirror. Training-specific consumers use
 * a generated workspace assembled from this tree and the small
 * tests/fixtures/kbengine-demo-training-assets overlay. Its *_assets directory
 * name keeps workspace discovery behavior under test without retaining a
 * second full copy of the demo project as the long-term source of truth.
 */
export const DEMO_ASSETS_ROOT = path.join(REPO_ROOT, 'templates', 'assets');
export const DEMO_TRAINING_ASSETS_ROOT = path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-training-assets');

let trainingWorkspace: string | undefined;

/** Materialize the current demo plus training-only corpus in a *_assets workspace. */
export const materializeDemoTrainingWorkspace = (): string => {
  if (trainingWorkspace) return trainingWorkspace;

  const tempParent = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-demo-training-'));
  const root = path.join(tempParent, 'kbengine_demo_assets');
  fs.mkdirSync(root);
  const copyOptions = {
    recursive: true,
    filter: (source: string): boolean =>
      !source.split(path.sep).includes('__pycache__') && !source.endsWith('.pyc')
  };
  fs.cpSync(DEMO_ASSETS_ROOT, root, copyOptions);

  for (const entry of fs.readdirSync(DEMO_TRAINING_ASSETS_ROOT, { withFileTypes: true })) {
    if (entry.isFile() && entry.name === 'entities.fragment.xml') continue;
    fs.cpSync(
      path.join(DEMO_TRAINING_ASSETS_ROOT, entry.name),
      path.join(root, entry.name),
      copyOptions
    );
  }

  const entitiesPath = path.join(root, 'scripts', 'entities.xml');
  let entities = fs.readFileSync(entitiesPath, 'utf8');
  const fragment = fs.readFileSync(path.join(DEMO_TRAINING_ASSETS_ROOT, 'entities.fragment.xml'), 'utf8');
  const missingRegistrations = fragment.split(/\r?\n/).filter(line => {
    const name = line.match(/<([A-Za-z_][A-Za-z0-9_]*)\b/)?.[1];
    return name && !new RegExp(`<${name}(?:\\s|>)`).test(entities);
  });
  if (missingRegistrations.length > 0) {
    if (!entities.includes('</root>')) throw new Error('Demo template entities.xml has no closing root element');
    entities = entities.replace('</root>', `${missingRegistrations.join('\n')}\n</root>`);
    fs.writeFileSync(entitiesPath, entities);
  }

  trainingWorkspace = root;
  process.once('exit', () => fs.rmSync(tempParent, { recursive: true, force: true }));
  return root;
};

/** Join a path under the demo template root. */
export const demoAsset = (...parts: string[]): string => path.join(DEMO_ASSETS_ROOT, ...parts);
