/**
 * LEM Pilot Endpoint — Cloudflare Worker + KV
 *
 * Receives GitHub webhook deliveries and stores them in KV
 * for the real-world corroboration pilot experiment.
 *
 * Routes:
 *   POST /hook    — GitHub webhook receiver (responds 200)
 *   GET  /events  — Returns all stored events as JSON array
 *   GET  /reset   — Clears stored events
 *   GET  /status  — Health check with event count
 */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    if (url.pathname === '/hook' && request.method === 'POST') {
      const body = await request.json();
      const deliveryId = request.headers.get('x-github-delivery') || crypto.randomUUID();
      const event = {
        received_at: Date.now(),
        event_type: request.headers.get('x-github-event'),
        delivery_id: deliveryId,
        action: body.action || null,
        issue_number: body.issue?.number || null,
        issue_title: body.issue?.title || null,
        sender: body.sender?.login || null,
      };
      await env.EVENTS.put(`evt:${deliveryId}`, JSON.stringify(event));
      return new Response('ok', { status: 200, headers });
    }

    if (url.pathname === '/events') {
      const list = await env.EVENTS.list({ prefix: 'evt:' });
      const events = [];
      for (const key of list.keys) {
        const val = await env.EVENTS.get(key.name);
        if (val) events.push(JSON.parse(val));
      }
      events.sort((a, b) => a.received_at - b.received_at);
      return new Response(JSON.stringify(events), { headers });
    }

    if (url.pathname === '/reset') {
      const list = await env.EVENTS.list({ prefix: 'evt:' });
      for (const key of list.keys) {
        await env.EVENTS.delete(key.name);
      }
      return new Response(JSON.stringify({ reset: true, deleted: list.keys.length, timestamp: Date.now() }), { headers });
    }

    if (url.pathname === '/status') {
      const list = await env.EVENTS.list({ prefix: 'evt:' });
      return new Response(JSON.stringify({ event_count: list.keys.length, uptime: 'ok' }), { headers });
    }

    return new Response(JSON.stringify({ name: 'lem-pilot-endpoint' }), { status: 200, headers });
  },
};
