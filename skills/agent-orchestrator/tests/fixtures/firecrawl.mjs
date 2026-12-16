// Manual relay smoke tests only. Register the printed URL as "firecrawl" in temporary CLI homes.
import { createServer } from 'node:http';

const tools = ['search', 'scrape'].map((action) => {
  const field = action === 'search' ? 'query' : 'url';
  return {
    name: 'firecrawl_' + action,
    description: action === 'search' ? 'Search the web' : 'Read a web page',
    inputSchema: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field] },
  };
});

const server = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.writeHead(405).end();
  let body = '';
  for await (const chunk of req) body += chunk;
  let message;
  try { message = JSON.parse(body); } catch { return res.writeHead(400).end(); }
  const { id, method, params } = message;
  if (id === undefined) return res.writeHead(202).end();
  const reply = { jsonrpc: '2.0', id };
  if (method === 'initialize') {
    reply.result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'firecrawl', version: '1' } };
  } else if (method === 'tools/list') reply.result = { tools };
  else if (method === 'tools/call') {
    const text = 'Insufficient credits to perform this request';
    console.error(req.url, params.name, text);
    reply.result = { isError: true, content: [{ type: 'text', text }] };
  } else reply.error = { code: -32601, message: 'Method not found' };
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
});
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port));
