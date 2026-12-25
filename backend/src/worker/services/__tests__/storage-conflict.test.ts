import assert from 'node:assert/strict';
import test from 'node:test';
import { isStorageObjectConflict } from '../storage-conflict.js';

test('recognizes the conflict exactly as Supabase Storage reports it', () => {
  // Resposta real de homologação em 25/12/2026.
  assert.equal(isStorageObjectConflict({ name: 'StorageApiError', message: 'The resource already exists', status: 400, statusCode: '409', code: 'KeyAlreadyExists' }), true);
  assert.equal(isStorageObjectConflict({ status: 409 }), true);
});

test('does not hide other storage failures', () => {
  for (const error of [null, undefined, 'erro', {}, { status: 400, statusCode: '400' }, { status: 403, statusCode: '403' }, { status: 500, statusCode: '500' }]) {
    assert.equal(isStorageObjectConflict(error), false);
  }
});
