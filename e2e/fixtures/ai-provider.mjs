import { createServer } from 'node:http';

const port = Number(process.env.E2E_AI_PORT || 43127);
let mode = 'valid';
const requests = [];

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/__health') return send(res, 200, { ok: true, mode });
  if (url.pathname === '/__mode') {
    mode = url.searchParams.get('mode') || 'valid';
    return send(res, 200, { ok: true, mode });
  }
  if (url.pathname === '/__requests') return send(res, 200, { ok: true, mode, requests });
  if (url.pathname !== '/v1/chat/completions') return send(res, 404, { ok: false, error: 'not found' });

  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body;
  try { body = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: 'invalid json' }); }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const prompt = messages.map((message) => String(message.content || '')).join('\n');
  const answer = prompt.match(/<learner_answer>(?:作答（可能含 ASR 转写）：)?([\s\S]*?)<\/learner_answer>/i)?.[1]?.trim() || 'I can explain this clearly with a relevant example.';
  requests.push({ at: new Date().toISOString(), mode, model: body.model, answer });
  if (requests.length > 200) requests.shift();

  if (mode === 'unavailable') return send(res, 503, { error: 'fixture provider unavailable' });
  if (mode === 'invalid-json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      choices: [{ message: { content: '{not-json' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  }
  if (mode === 'invalid-schema') {
    const content = JSON.stringify({ estimated_level: 'B1', dimensions: [], confidence: 'ALIEN' });
    return send(res, 200, {
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
  }
  if (mode === 'delayed') await new Promise((resolveDelay) => setTimeout(resolveDelay, 800));
  const low = mode === 'low';
  const content = JSON.stringify({
    estimated_level: 'B1',
    level_range: ['B1', 'B1'],
    dimensions: [{
      criterion: '任务完成度', score: 2,
      evidence: answer.slice(0, 120), comment: 'Synthetic local E2E provider evaluation',
    }],
    strengths: ['The response addresses the task.'],
    issues: low ? ['A follow-up sample is needed to verify this estimate.'] : [],
    confidence: low ? 'LOW' : 'MEDIUM',
    limitations: low ? 'Low-confidence synthetic response requiring follow-up.' : 'Synthetic E2E provider response; not a real assessment.',
    needs_follow_up: low,
  });
  return send(res, 200, {
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
});

server.listen(port, '127.0.0.1', () => console.log(`E2E AI fixture listening on ${port}`));
