const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } };
export const codexKey = `fixture.${btoa(JSON.stringify(claims))}.fixture`;

export function codexResponse() {
  const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'done' }] };
  const events = [
    { type: 'response.created', response: { id: 'res_1' } },
    { type: 'response.output_item.added', item: { ...item, content: [] } },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id: 'res_1', status: 'completed', output: [item] } },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}
