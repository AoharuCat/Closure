import { expect, it } from 'vitest';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '../src/contracts/workspace-paths';

it('names the sole active directory and the explicit migration input', () => {
  expect(WORKSPACE_DIRECTORY_NAME).toBe('.closure');
  expect(LEGACY_WORKSPACE_DIRECTORY_NAME).toBe('.orison');
});
