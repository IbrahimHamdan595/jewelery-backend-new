import type { FastifyInstance } from 'fastify';

type Answer = Awaited<ReturnType<FastifyInstance['inject']>>;

const PRICE_CHANGED = /today's price is (-?[\d.]+)\. Refresh/;

/**
 * POST /api/orders as a till whose screen shows today's total, for tests about something else. The total comes from the server's own
 * refusal of a wrong one, which writes nothing; any other answer to that first request is the answer.
 */
export async function postOrder(app: FastifyInstance, cookie: string | null, body: Record<string, unknown>): Promise<Answer> {
  const send = (expected_total_usd: string) =>
    app.inject({ method: 'POST', url: '/api/orders', headers: cookie ? { cookie } : {}, payload: { ...body, expected_total_usd } });
  const asked = await send('-1.00'); // no order totals this, so the first request never creates one
  const total = PRICE_CHANGED.exec(asked.body)?.[1];
  return total === undefined ? asked : send(total);
}

/**
 * A till sale in the pending flow, for tests written against the one-step checkout: POST /api/orders without the payment fields,
 * then POST /orders/:id/pay as the same user. A refused create answers as it is; otherwise the pay answers for the sale, its 200 as
 * the checkout's 201. A refused pay leaves the order PENDING.
 */
export async function sellAndPay(app: FastifyInstance, cookie: string, body: Record<string, unknown>): Promise<Answer> {
  const { payment_method, ...order } = body;
  const headers = { cookie };
  const created = await postOrder(app, cookie, order);
  if (created.statusCode !== 201) return created;
  const { id } = created.json<{ id: string }>();
  const paid = await app.inject({
    method: 'POST', url: `/api/orders/${id}/pay`, headers,
    payload: { payment_method: payment_method ?? 'CASH', customer_id: (body.customer_id as string | null | undefined) ?? null },
  });
  return Object.assign(paid, { statusCode: paid.statusCode === 200 ? 201 : paid.statusCode });
}
