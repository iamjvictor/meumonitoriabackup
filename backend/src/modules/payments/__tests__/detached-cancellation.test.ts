import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldPreserveDetachedCancellation } from '../infrastructure/persistence/payment-event.repository.js';

test('pagamento posterior preserva cancelamento pendente de Pix avulso', () => {
  assert.equal(shouldPreserveDetachedCancellation('CANCEL_PENDING', null), true);
  assert.equal(shouldPreserveDetachedCancellation('ACTIVE', null), false);
  assert.equal(shouldPreserveDetachedCancellation('CANCEL_PENDING', 'provider-sub'), false);
});
