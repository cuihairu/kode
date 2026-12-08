import * as path from 'path';

/** Repo root (this helper lives two levels under it). */
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * TEST-DEMO-SRC stage 1: templates/assets is the single source of truth for
 * the demo corpus (2026-11-29 user order: tests may read the demo directly).
 * Migrated tests take their file paths from here instead of the
 * tests/fixtures/kbengine-demo-assets mirror. The mirror's remaining
 * consumers migrate in later batches: workspace-root-shaped tests first need
 * the tmp-copy pattern (discovery keys on the *__assets directory-name
 * convention, which "templates/assets" does not satisfy), and the
 * navigation/training cut assets (Training and Elite entities,
 * navigation-cases.json, common/training) only exist in the mirror.
 */
export const DEMO_ASSETS_ROOT = path.join(REPO_ROOT, 'templates', 'assets');

/** Join a path under the demo template root. */
export const demoAsset = (...parts: string[]): string => path.join(DEMO_ASSETS_ROOT, ...parts);
