// SPDX-License-Identifier: Apache-2.0
// Vendored from SilkBroad/spec vectors/connector.mjs at 46415d8. Re-copy when the spec changes; do not edit here.
// Checks a connector transcript against spec/connectors.md. A transcript is text, one message per line:
// "> " + JSON (node to connector) or "< " + JSON (connector to node). Throws on the first violation.
const MAX_LINE = 2 * 1024 * 1024;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = v => typeof v === 'string' && v.length >= 1 && v.length <= 64;
const isUnit = v => typeof v === 'string' && /^unit:[a-z0-9-]{1,32}$/.test(v);
const need = (cond, msg) => { if (!cond) throw new Error(msg); };

const fromNode = {
  describe: () => {},
  validate: m => need('input' in m, 'validate needs input'),
  run: m => {
    need('input' in m, 'run needs input');
    need(m.meter === null || (isObj(m.meter) && isUnit(m.meter.per)), 'run meter must be null or { per: "unit:NAME" }');
    need(isObj(m.limits) && Number.isSafeInteger(m.limits.maxOutputBytes) && m.limits.maxOutputBytes > 0, 'run needs limits.maxOutputBytes');
  },
  cancel: () => {},
};
const fromConnector = {
  describe: m => {
    need(typeof m.service === 'string' && m.service.length > 0, 'describe needs service');
    need(isObj(m.details) && Buffer.byteLength(JSON.stringify(m.details)) <= 1024, 'describe details must be an object of at most 1 KiB');
    need(m.delivery === undefined || m.delivery === 'side', 'delivery must be "side" or absent');
    need(m.meters === undefined || (Array.isArray(m.meters) && m.meters.every(isUnit)), 'meters must be unit:NAME strings');
  },
  valid: () => {},
  piece: m => need(typeof m.text === 'string', 'piece needs text'),
  meter: m => need(Number.isSafeInteger(m.quantity) && m.quantity > 0, 'meter quantity must be a positive integer'),
  event: m => need(isObj(m.event), 'event needs an event object'),
  done: () => {},
  error: m => need((m.code === 'bad_input' || m.code === 'failed') && typeof m.message === 'string', 'error needs code bad_input|failed and message'),
};

export function checkTranscript(text) {
  const lines = text.split('\n').filter(l => l.length);
  const jobs = new Map(); // id -> { op: 'validate'|'run', meter, answered, cancelled, closed }
  let described = false, asked = false;
  lines.forEach((line, i) => {
    const at = `line ${i + 1}`;
    need(Buffer.byteLength(line) <= MAX_LINE + 2, `${at}: line over 2 MiB`);
    const dir = line.slice(0, 2);
    need(dir === '> ' || dir === '< ', `${at}: must start with "> " or "< "`);
    let m;
    try { m = JSON.parse(line.slice(2)); } catch { throw new Error(`${at}: not JSON`); }
    need(isObj(m), `${at}: not a JSON object`);
    const table = dir === '> ' ? fromNode : fromConnector;
    need(Object.hasOwn(table, m.type), `${at}: unknown type ${JSON.stringify(m.type)}`);
    try { table[m.type](m); } catch (e) { throw new Error(`${at}: ${e.message}`); }
    if (m.type === 'describe') {
      if (dir === '> ') { need(!asked, `${at}: describe sent twice`); asked = true; }
      else { need(asked && !described, `${at}: describe answer without a request`); described = true; }
      return;
    }
    need(isId(m.id), `${at}: id must be a string of 1 to 64 characters`);
    if (dir === '> ') {
      need(described, `${at}: ${m.type} before describe`);
      if (m.type === 'cancel') { need(jobs.has(m.id), `${at}: cancel for unknown id`); jobs.get(m.id).cancelled = true; return; }
      const open = jobs.get(m.id);
      need(!open || open.closed, `${at}: id ${m.id} already open`);
      jobs.set(m.id, { op: m.type, meter: m.meter ?? null, closed: false, cancelled: false });
      return;
    }
    const job = jobs.get(m.id);
    need(job, `${at}: ${m.type} for unknown id ${m.id}`);
    if (job.cancelled) return; // anything after cancel is ignored
    need(!job.closed, `${at}: ${m.type} after the job ended`);
    if (job.op === 'validate') need(m.type === 'valid' || m.type === 'error', `${at}: validate answered with ${m.type}`);
    else need(m.type !== 'valid', `${at}: valid answers only validate`);
    if (m.type === 'meter') need(job.meter !== null, `${at}: meter on an unmetered run`);
    if (m.type === 'valid' || m.type === 'done' || m.type === 'error') job.closed = true;
  });
  for (const [id, job] of jobs) need(job.closed || job.cancelled, `job ${id} never ended`);
  return { jobs: jobs.size };
}
