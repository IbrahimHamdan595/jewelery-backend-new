import type { FastifyInstance } from 'fastify';

type Answer = Awaited<ReturnType<FastifyInstance['inject']>>;

/**
 * A till sale in the pending flow, for tests written against the one-step checkout: POST /api/orders without the payment fields,
 * then POST /orders/:id/pay as the same user. A refused create answers as it is; otherwise the pay answers for the sale, its 200 as
 * the checkout's 201. A refused pay leaves the order PENDING.
 */
export async function sellAndPay(app: FastifyInstance, cookie: string, body: Record<string, unknown>): Promise<Answer> {
  const { payment_method, ...order } = body;
  const headers = { cookie };
  const created = await app.inject({ method: 'POST', url: '/api/orders', headers, payload: order });
  if (created.statusCode !== 201) return created;
  const { id } = created.json<{ id: string }>();
  const paid = await app.inject({
    method: 'POST', url: `/api/orders/${id}/pay`, headers,
    payload: { payment_method: payment_method ?? 'CASH', customer_id: (body.customer_id as string | null | undefined) ?? null },
  });
  return Object.assign(paid, { statusCode: paid.statusCode === 200 ? 201 : paid.statusCode });
}
