// A made-up model server. It answers from the conversation in the request, never from a count of requests, so that a
// title, a token count or a repeated request changes nothing.
import http from 'node:http';
import { appendFileSync } from 'node:fs';
import { prompts, task } from './words.mjs';

const PORT = 18700;
export const url = `http://127.0.0.1:${PORT}`;

/** What to answer: `{ said }`, a list of steps by prompt; each step is a list of parts, `{ thought }`, `{ text }` or `{ call, input }`. */
export async function serve({ steps, special }) {
  // A conversation is `[{ who: 'user' | 'agent' | 'result', text }]`. The last known prompt in it decides, and the number of
  // answers since then says how far the agent is.
  const answer = (talk, body) => {
    const extra = special(talk, body);
    if (extra) return extra;
    const known = Object.entries({ ...prompts, helper: task });
    for (let at = talk.length - 1; at >= 0; at--) {
      if (talk[at].who !== 'user') continue;
      const name = known.find(([, words]) => talk[at].text.includes(words))?.[0];
      if (!name) continue;
      const done = talk.slice(at + 1).filter((entry) => entry.who === 'agent').length;
      const step = steps[name][done];
      return typeof step === 'function' ? step(talk) : step ?? [{ text: 'Nothing more.' }];
    }
    return [{ text: 'Nothing to do.' }];
  };
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', (part) => (text += part));
    request.on('end', () => {
      const wire = Object.entries(wires).find(([path]) => request.url.split('?')[0].endsWith(path))?.[1];
      const body = wire && request.method === 'POST' ? JSON.parse(text) : null;
      const parts = body && answer(wire.talk(body), body);
      appendFileSync('/log/requests.jsonl', `${JSON.stringify({ method: request.method, url: request.url, body: body ?? text, parts })}\n`);
      if (!body) return response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"type":"not_found_error","message":"not here"}}');
      wire.reply(response, body, parts, Math.ceil(text.length / 4));
    });
  });
  await new Promise((ready) => server.listen(PORT, '127.0.0.1', ready));
}

let ids = 0;
const id = (kind) => `${kind}_told${String(++ids).padStart(4, '0')}`;
const joined = (content) => (typeof content === 'string' ? content : (content ?? []).map((block) => block.text ?? '').join('\n'));

/** The Messages API, for Claude Code and omp. */
const messages = {
  talk: (body) =>
    body.messages.flatMap(({ role, content }) => {
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      if (role === 'assistant') return [{ who: 'agent', text: joined(blocks) }];
      return blocks.map((block) =>
        block.type === 'tool_result' ? { who: 'result', text: joined(block.content), failed: block.is_error === true } : { who: 'user', text: block.text ?? '' },
      );
    }),
  reply(response, body, parts, read) {
    // The real one sends no words of its thinking when they are not asked for, only the signature.
    const thinks = body.thinking && body.thinking.type !== 'disabled';
    const blocks = parts
      .filter((part) => thinks || part.thought === undefined)
      .map((part) => {
        if (part.thought !== undefined) return { type: 'thinking', thinking: body.thinking.display === 'omitted' ? '' : part.thought, signature: 'bWFkZSB1cA==' };
        if (part.call) return { type: 'tool_use', id: id('toolu'), name: part.call, input: part.input };
        return { type: 'text', text: part.text };
      });
    const usage = { input_tokens: read, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
    const message = { id: id('msg'), type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage };
    const stop_reason = blocks.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn';
    const output_tokens = Math.ceil(JSON.stringify(blocks).length / 4);
    if (!body.stream) {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify({ ...message, content: blocks, stop_reason, usage: { ...usage, output_tokens } }));
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message });
    blocks.forEach((block, index) => {
      const delta = (value) => send('content_block_delta', { index, delta: value });
      if (block.type === 'thinking') {
        send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
        if (block.thinking) delta({ type: 'thinking_delta', thinking: block.thinking });
        delta({ type: 'signature_delta', signature: block.signature });
      } else if (block.type === 'text') {
        send('content_block_start', { index, content_block: { type: 'text', text: '' } });
        delta({ type: 'text_delta', text: block.text });
      } else {
        send('content_block_start', { index, content_block: { ...block, input: {} } });
        delta({ type: 'input_json_delta', partial_json: JSON.stringify(block.input) });
      }
      send('content_block_stop', { index });
    });
    send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens } });
    send('message_stop', {});
    response.end();
  },
};

const wires = { '/messages': messages };
