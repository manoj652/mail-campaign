// One JSON line per event in production, a short readable line everywhere else.
// Never pass passwords, tokens or keys as fields. Email addresses are taken out here, because mail servers repeat them in their answers.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

const asJson = () => (process.env.LOG_FORMAT ? process.env.LOG_FORMAT === 'json' : process.env.NODE_ENV === 'production');

// Turns an Error into plain fields. fetch() hides the useful part (ECONNREFUSED and so on) in `cause`.
function errorFields(e) {
  if (!(e instanceof Error)) return { error: String(e) };
  return { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.cause ? { cause: e.cause.code || e.cause.message } : {}), stack: e.stack };
}

const hide = (v) => (typeof v === 'string' ? v.replace(/[^\s<>"'(),:;=@]{1,64}@((?:[a-z0-9-]+\.)+[a-z0-9-]{2,})/gi, '…@$1') : v);

function write(level, msg, { err, ...fields } = {}) {
  if (LEVELS[level] < (LEVELS[process.env.LOG_LEVEL] ?? LEVELS.info)) return;
  const all = { ...fields, ...(err ? errorFields(err) : {}) };
  const out = level === 'warn' || level === 'error' ? console.error : console.log;
  if (asJson()) return out(JSON.stringify({ time: new Date().toISOString(), level, msg, ...all }, (_, v) => hide(v)));
  const { stack, ...rest } = all;
  const extra = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
  out(hide(`${level === 'info' ? '' : `[${level}] `}${msg}${extra ? `  ${extra}` : ''}${level === 'error' && stack ? `\n${stack}` : ''}`));
}

export const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((l) => [l, (msg, fields) => write(l, msg, fields)]));
