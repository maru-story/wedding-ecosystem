import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const callbackSchema = z
  .object({ order_id: z.string().uuid(), outcome: z.enum(['paid', 'failed', 'expired']) })
  .strict();
export type Callback = z.infer<typeof callbackSchema>;
type Checkout = { order_id: string; amount_due: number };

export interface PaymentGatewayAdapter {
  createCheckout(input: Checkout): { payment_url: string };
  verifyCallback(req: unknown): Callback;
}

function requireDevMock() {
  if (process.env.NODE_ENV === 'production' || process.env.PAYMENT_ADAPTER !== 'dev_mock')
    throw new Error('DevMock is disabled');
}
export class DevMockPaymentAdapter implements PaymentGatewayAdapter {
  constructor() {
    requireDevMock();
  }
  createCheckout({ order_id }: Checkout) {
    requireDevMock();
    return { payment_url: '/v1/payments/dev-mock/simulate?order_id=' + order_id };
  }
  verifyCallback(req: unknown) {
    requireDevMock();
    return callbackSchema.parse(req);
  }
}
export function resolveGateway(): PaymentGatewayAdapter | undefined {
  if (process.env.PAYMENT_ADAPTER !== 'dev_mock') return;
  requireDevMock();
  return new DevMockPaymentAdapter();
}

export function receipt(secret: string, id: string, expires: number) {
  const mac = createHmac('sha256', secret)
    .update('order-receipt:' + id + ':' + expires)
    .digest('base64url');
  return expires + '.' + mac;
}
export function validReceipt(secret: string, id: string, token: string) {
  const expires = Number(token.split('.')[0]);
  if (!Number.isSafeInteger(expires) || expires <= Date.now()) return false;
  const expected = Buffer.from(receipt(secret, id, expires));
  const actual = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(expected, actual);
}
